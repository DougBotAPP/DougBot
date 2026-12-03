import { afterEach, describe, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

/** Marketplace HTTP API tests (docs/adr/doug-0114-marketplace-bots-skills.md). */

let t: TestServer;
afterEach(() => t?.close());

async function createOrg(b: ReturnType<typeof browser>, name: string) {
  const res = await b("/api/app/organizations", { json: { name } });
  expect(res.status).toBe(201);
  return ((await res.json()) as { organization: { id: string } }).organization.id;
}

describe("marketplace routes", () => {
  test("lists catalog, imports bots and skills to target agents, publishes, deletes, and enforces auth", async () => {
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const orgId = await createOrg(owner, "Acme");
    const base = `/api/app/organizations/${orgId}/marketplace`;

    // Unauthenticated request is rejected.
    const unauth = await t.app.request(`/api/app/organizations/${orgId}/marketplace`);
    expect(unauth.status).toBe(401);

    // GET catalog with locale and filters.
    const catRes = await owner(`${base}?locale=pt-BR`);
    expect(catRes.status).toBe(200);
    const catalog = (await catRes.json()) as {
      categories: string[];
      bots: { id: string; slug: string }[];
      skills: { id: string; slug: string }[];
      editableAgents: { id: string; handle: string; isRightHand: boolean }[];
      permissions: { canImportBots: boolean; canInstallTeamSkills: boolean; canPublish: boolean };
    };
    expect(catalog.bots).toHaveLength(12);
    expect(catalog.skills).toHaveLength(16);
    expect(catalog.permissions).toEqual({
      canImportBots: true,
      canInstallTeamSkills: true,
      canPublish: true,
    });

    // POST bot import (1-click) and second import handle collision.
    const importBotRes = await owner(`${base}/bots/builtin-bot-maia/import`, { json: { locale: "pt-BR" } });
    expect(importBotRes.status).toBe(201);
    const botImported = (await importBotRes.json()) as {
      agent: { id: string; handle: string; name: string };
      skills: { id: string; name: string }[];
      knowledgeCount: number;
      renamedHandle: boolean;
      installId: string;
    };
    expect(botImported.agent.handle).toBe("maia");
    expect(botImported.renamedHandle).toBe(false);
    expect(botImported.skills.length).toBe(3);
    expect(botImported.knowledgeCount).toBeGreaterThanOrEqual(3);

    const dupImportRes = await owner(`${base}/bots/builtin-bot-maia/import`, { json: {} });
    expect(dupImportRes.status).toBe(201);
    const dupImported = (await dupImportRes.json()) as {
      agent: { id: string; handle: string };
      renamedHandle: boolean;
    };
    expect(dupImported.agent.handle).toBe("maia-2");
    expect(dupImported.renamedHandle).toBe(true);

    // POST skill import targeted at both imported bots, then idempotent repeat.
    const importSkillRes = await owner(`${base}/skills/builtin-skill-resumo-executivo/import`, {
      json: { agentIds: [botImported.agent.id, dupImported.agent.id] },
    });
    expect(importSkillRes.status).toBe(201);
    const skillImported = (await importSkillRes.json()) as {
      skill: { id: string; name: string };
      assignedAgentIds: string[];
      alreadyAssignedAgentIds: string[];
      created: boolean;
    };
    expect(skillImported.created).toBe(true);
    expect(skillImported.skill.name).toBe("resumo-executivo");
    expect(skillImported.assignedAgentIds.sort()).toEqual([botImported.agent.id, dupImported.agent.id].sort());
    expect(skillImported.alreadyAssignedAgentIds).toEqual([]);

    const repeatSkillRes = await owner(`${base}/skills/builtin-skill-resumo-executivo/import`, {
      json: { agentIds: [botImported.agent.id] },
    });
    expect(repeatSkillRes.status).toBe(201);
    expect(await repeatSkillRes.json()).toMatchObject({
      assignedAgentIds: [],
      alreadyAssignedAgentIds: [botImported.agent.id],
      created: false,
    });

    // POST publish bot and publish skill.
    const pubBotRes = await owner(`${base}/publish/bot`, {
      json: {
        agentId: botImported.agent.id,
        name: "Maia Custom",
        summary: "Workspace marketing specialist",
        category: "marketing",
        visibility: "org",
      },
    });
    expect(pubBotRes.status).toBe(201);
    const botListing = (await pubBotRes.json()) as { id: string; itemId: string; visibility: string };
    expect(botListing.visibility).toBe("org");

    const pubSkillRes = await owner(`${base}/publish/skill`, {
      json: {
        skillId: skillImported.skill.id,
        category: "productivity",
        visibility: "public",
      },
    });
    expect(pubSkillRes.status).toBe(201);
    const skillListing = (await pubSkillRes.json()) as { id: string; itemId: string; visibility: string };
    expect(skillListing.visibility).toBe("public");

    // Refuses publishing right-hand agent (400).
    const rightHand = catalog.editableAgents.find((a) => a.isRightHand);
    if (!rightHand) throw new Error("expected right hand");
    const refuseRh = await owner(`${base}/publish/bot`, { json: { agentId: rightHand.id } });
    expect(refuseRh.status).toBe(400);

    // Non-admin member CAN publish team skill (201), but cannot send skill to owner's agent (403).
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");
    const memberPub = await member(`${base}/publish/skill`, { json: { skillId: skillImported.skill.id } });
    expect(memberPub.status).toBe(201);
    const memberSend = await member(`${base}/skills/builtin-skill-checklist-qa/import`, {
      json: { agentIds: [botImported.agent.id] },
    });
    expect(memberSend.status).toBe(403);

    // Unknown item returns 404, invalid custom handle returns 400, and custom flags work.
    const missingItem = await owner(`${base}/bots/builtin-bot-does-not-exist/import`, { json: {} });
    expect(missingItem.status).toBe(404);
    const badHandle = await owner(`${base}/bots/builtin-bot-vitor/import`, { json: { handle: "a" } });
    expect(badHandle.status).toBe(400);
    const customBotRes = await owner(`${base}/bots/builtin-bot-vitor/import`, {
      json: { name: "Vitor Custom", handle: "vitor-2", includeSkills: false, includeKnowledge: false },
    });
    expect(customBotRes.status).toBe(201);
    const customBot = (await customBotRes.json()) as {
      agent: { id: string; name: string; handle: string };
      skills: unknown[];
      knowledgeCount: number;
    };
    expect(customBot.agent).toMatchObject({ name: "Vitor Custom", handle: "vitor-2" });
    expect(customBot.skills).toEqual([]);
    expect(customBot.knowledgeCount).toBe(0);

    // Stranger from another org gets 403 on orgId, cannot delete owner's listing from their org,
    // sees `public` listings (not `org`-only), and cannot target owner's agent from their org (404).
    const stranger = browser(t);
    await signUp(stranger, "stranger@example.com");
    expect((await stranger(base)).status).toBe(403);
    const otherOrgId = await createOrg(stranger, "Other");
    const otherBase = `/api/app/organizations/${otherOrgId}/marketplace`;
    expect((await stranger(`${otherBase}/listings/${skillListing.id}`, { method: "DELETE" })).status).toBe(404);
    const otherCatalog = (await (await stranger(otherBase)).json()) as {
      bots: { id: string }[];
      skills: { id: string }[];
    };
    expect(otherCatalog.bots.some((b) => b.id === botListing.itemId)).toBe(false);
    expect(otherCatalog.skills.some((s) => s.id === skillListing.itemId)).toBe(true);
    expect((await stranger(`${otherBase}/bots/${botListing.itemId}/import`, { json: {} })).status).toBe(404);
    expect((await stranger(`${otherBase}/skills/${skillListing.itemId}/import`, { json: {} })).status).toBe(201);
    expect(
      (
        await stranger(`${otherBase}/skills/builtin-skill-checklist-qa/import`, {
          json: { agentIds: [botImported.agent.id] },
        })
      ).status,
    ).toBe(404);

    // Owner deletes listing (204) and second delete returns 404.
    const delRes = await owner(`${base}/listings/${botListing.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(204);
    const delAgain = await owner(`${base}/listings/${botListing.id}`, { method: "DELETE" });
    expect(delAgain.status).toBe(404);
  });

  test("preview endpoint returns filtered snapshot and enforces seesAgentDetails and reserved author rules", async () => {
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const orgId = await createOrg(owner, "Acme");
    const base = `/api/app/organizations/${orgId}/marketplace`;

    const botRes = await owner(`${base}/bots/builtin-bot-maia/import`, { json: { locale: "pt-BR" } });
    expect(botRes.status).toBe(201);
    const maia = ((await botRes.json()) as { agent: { id: string } }).agent;

    const previewRes = await owner(`${base}/publish-preview/bot/${maia.id}`);
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      agentId: string;
      knowledge: unknown[];
      skills: { slug: string }[];
      skippedPrivateMemories: number;
    };
    expect(preview.agentId).toBe(maia.id);
    expect(preview.knowledge.length).toBeGreaterThanOrEqual(3);
    expect(preview.skills.map((s) => s.slug).sort()).toEqual([
      "auditoria-seo",
      "calendario-editorial",
      "copywriting-conversao",
    ]);
    expect(preview.skippedPrivateMemories).toBe(0);

    // Reserved curated author name is rejected with 400.
    const reservedRes = await owner(`${base}/publish/bot`, {
      json: { agentId: maia.id, authorName: "DougBot" },
    });
    expect(reservedRes.status).toBe(400);
    expect((await reservedRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "marketplace.reserved_author" },
    });

    // A non-admin member CAN preview and publish a shared agent (`seesAgentDetails`),
    // while owner-only private agents stay forbidden (403).
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");
    const memberPreview = await member(`${base}/publish-preview/bot/${maia.id}`);
    expect(memberPreview.status).toBe(200);
    const memberPublish = await member(`${base}/publish/bot`, {
      json: { agentId: maia.id, name: "Maia da Comunidade", visibility: "public" },
    });
    expect(memberPublish.status).toBe(201);

    const privRes = await owner(`/api/app/organizations/${orgId}/agents`, {
      json: { name: "Privado", handle: "privado", role: "Helper", audience: { mode: "owner", userIds: [] } },
    });
    expect(privRes.status).toBe(201);
    const privId = ((await privRes.json()) as { id: string }).id;
    expect((await member(`${base}/publish-preview/bot/${privId}`)).status).toBe(403);
    expect((await member(`${base}/publish/bot`, { json: { agentId: privId, visibility: "public" } })).status).toBe(403);
  });
});
