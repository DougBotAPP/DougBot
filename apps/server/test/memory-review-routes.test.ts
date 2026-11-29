import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { insertContextItem, insertMessage } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t.close());

test("memory-review settings routes: defaults, owner update, member 403, invalid interval 400, and OpenAPI", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const bia = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const org = `/api/app/organizations/${orgId}`;

  const initial = await owner(`${org}/memory-review`);
  expect(initial.status).toBe(200);
  expect(await initial.json()).toEqual({ interval: 0, skillLearning: "automatic", canEdit: true });

  const badInterval = await owner(`${org}/memory-review`, { method: "PUT", json: { interval: 15 } });
  expect(badInterval.status).toBe(400);

  const memberPut = await bia(`${org}/memory-review`, { method: "PUT", json: { interval: 20 } });
  expect(memberPut.status).toBe(403);

  const updated = await owner(`${org}/memory-review`, {
    method: "PUT",
    json: { interval: 20, skillLearning: "ask" },
  });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toEqual({ interval: 20, skillLearning: "ask", canEdit: true });

  const after = await owner(`${org}/memory-review`);
  expect(await after.json()).toEqual({ interval: 20, skillLearning: "ask", canEdit: true });

  const doc = (await (await owner("/api/openapi.json")).json()) as {
    components: { schemas: Record<string, unknown> };
  };
  expect(doc.components.schemas.MemoryReviewSettings).toBeDefined();
  expect(doc.components.schemas.SkillSuggestionSaveResult).toBeDefined();
});

test("PATCH memory inclusion sets inclusion and userControlled and exposes them in GET", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const org = `/api/app/organizations/${orgId}`;

  const agent = (await (await owner(`${org}/agents`, { json: { name: "Ada", handle: "ada" } })).json()) as {
    id: string;
  };

  const item = await insertContextItem(t.db, {
    orgId,
    agentId: agent.id,
    scopeType: "agent",
    scopeId: agent.id,
    kind: "fact",
    title: "Deploy note",
    content: "Deploy runs on Fridays at 14:00 BRT.",
    inclusion: "searchable",
    userControlled: false,
    createdByKind: "job",
  });

  const patched = await owner(`${org}/memories/${item.id}`, {
    method: "PATCH",
    json: { inclusion: "essential" },
  });
  expect(patched.status).toBe(200);
  const body = (await patched.json()) as { inclusion: string; userControlled: boolean };
  expect(body.inclusion).toBe("essential");
  expect(body.userControlled).toBe(true);

  const list = (await (await owner(`${org}/agents/${agent.id}/memories`)).json()) as {
    memories: { id: string; inclusion: string; userControlled: boolean }[];
  };
  const found = list.memories.find((m) => m.id === item.id);
  expect(found?.inclusion).toBe("essential");
  expect(found?.userControlled).toBe(true);
});

test("skill-suggestions save is idempotent and dismiss marks pending card dismissed", async () => {
  t = await createTestServer({
    reply: () => ({
      chunks: [
        JSON.stringify({
          description: "Exports the weekly KPI PDF report",
          instructions:
            "# Weekly KPI PDF\n\n1. Fetch numbers from Postgres.\n2. Render PDF with the company template.\n3. Verify totals before sending.",
        }),
      ],
    }),
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const org = `/api/app/organizations/${orgId}`;

  const dm = (await (await owner(`${org}/dms`, { json: { agentId } })).json()) as { channelId: string };

  const suggestionMsg = await insertMessage(t.db, {
    orgId,
    channelId: dm.channelId,
    author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
    body: "Salvar skill export-pdf-report?",
    meta: {
      memoryReview: true,
      skillSuggestion: {
        action: "create",
        name: "export-pdf-report",
        lesson: "Exporta o relatório semanal em PDF conferindo os totais.",
        status: "pending",
      },
    },
  });

  const save1 = await owner(`${org}/agents/${agentId}/skill-suggestions/${suggestionMsg.id}/save`, { json: {} });
  expect(save1.status).toBe(200);
  const saved1 = (await save1.json()) as {
    alreadySaved: boolean;
    action: string;
    skillId: string;
    slug: string;
    revision: number;
  };
  expect(saved1.alreadySaved).toBe(false);
  expect(saved1.action).toBe("created");
  expect(saved1.slug).toBe("export-pdf-report");
  expect(saved1.revision).toBe(1);

  // Calling save again is idempotent and does not recreate the skill.
  const save2 = await owner(`${org}/agents/${agentId}/skill-suggestions/${suggestionMsg.id}/save`, { json: {} });
  expect(save2.status).toBe(200);
  const saved2 = (await save2.json()) as { alreadySaved: boolean; skillId: string };
  expect(saved2.alreadySaved).toBe(true);
  expect(saved2.skillId).toBe(saved1.skillId);

  // Second pending card can be dismissed cleanly.
  const dismissMsg = await insertMessage(t.db, {
    orgId,
    channelId: dm.channelId,
    author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
    body: "Salvar skill other-skill?",
    meta: {
      memoryReview: true,
      skillSuggestion: {
        action: "create",
        name: "other-skill",
        lesson: "Passo a passo alternativo.",
        status: "pending",
      },
    },
  });
  const dismissed = await owner(`${org}/agents/${agentId}/skill-suggestions/${dismissMsg.id}/dismiss`, { json: {} });
  expect(dismissed.status).toBe(200);
  expect(await dismissed.json()).toEqual({ dismissed: true });

  const [reloaded] = await t.db.select().from(schema.messages).where(eq(schema.messages.id, dismissMsg.id));
  const reloadedMeta = reloaded?.meta as { skillSuggestion?: { status?: string } } | undefined;
  expect(reloadedMeta?.skillSuggestion?.status).toBe("dismissed");
});

test("memory-cleanup admin routes: propose -> latest -> apply -> revert and member 403", async () => {
  let archiveId = "";
  t = await createTestServer({
    env: { ALLOW_SIGNUP: "true" },
    reply: () => ({
      chunks: [
        JSON.stringify({
          archive: [{ itemId: archiveId, reason: "Duplicate legacy note" }],
          merge: [],
          promoteToSkill: [],
          rewriteInstructions: null,
        }),
      ],
    }),
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const bia = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const org = `/api/app/organizations/${orgId}`;

  const item = await insertContextItem(t.db, {
    orgId,
    agentId,
    scopeType: "agent",
    scopeId: agentId,
    kind: "fact",
    title: "Stale fact",
    content: "Old legacy note to archive.",
    inclusion: "searchable",
    userControlled: false,
    createdByKind: "job",
  });
  archiveId = item.id;

  expect((await bia(`${org}/agents/${agentId}/memory-cleanup/propose`, { json: {} })).status).toBe(403);
  expect((await bia(`${org}/agents/${agentId}/memory-cleanup/latest`)).status).toBe(403);

  const proposedRes = await owner(`${org}/agents/${agentId}/memory-cleanup/propose`, { json: {} });
  expect(proposedRes.status).toBe(200);
  const proposed = (await proposedRes.json()) as { id: string; status: string };
  expect(proposed.status).toBe("proposed");

  const latestRes = await owner(`${org}/agents/${agentId}/memory-cleanup/latest`);
  expect(latestRes.status).toBe(200);
  expect(((await latestRes.json()) as { proposal: { id: string } | null }).proposal?.id).toBe(proposed.id);

  const appliedRes = await owner(`${org}/memory-cleanup/${proposed.id}/apply`, { json: {} });
  expect(appliedRes.status).toBe(200);
  expect(((await appliedRes.json()) as { status: string }).status).toBe("applied");

  const revertedRes = await owner(`${org}/memory-cleanup/${proposed.id}/revert`, { json: {} });
  expect(revertedRes.status).toBe(200);
  expect(((await revertedRes.json()) as { status: string }).status).toBe("reverted");
});
