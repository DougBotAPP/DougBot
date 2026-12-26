import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { insertContextItem } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  const current = t;
  t = undefined;
  await current?.close();
});

test("GET …/memories scopes supersededBy lookup to orgId and never leaks cross-org superseded text", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);

  const [otherOrg] = await t.db.insert(schema.organizations).values({ name: "Other Tenant" }).returning();
  if (!otherOrg) throw new Error("Expected other organization");
  const otherOrgId = otherOrg.id;

  const currentA = await insertContextItem(t.db, {
    orgId,
    agentId,
    scopeType: "agent",
    scopeId: agentId,
    kind: "fact",
    title: "Current A",
    content: "Deploy on Tuesdays",
    createdByKind: "agent",
  });
  await t.db.insert(schema.contextItems).values({
    orgId,
    agentId,
    scopeType: "agent",
    scopeId: agentId,
    kind: "fact",
    title: "Old A",
    content: "Deploy on Mondays",
    supersededBy: currentA.id,
    createdByKind: "agent",
  });

  const currentB = await insertContextItem(t.db, {
    orgId,
    agentId,
    scopeType: "agent",
    scopeId: agentId,
    kind: "fact",
    title: "Current B",
    content: "Use Postgres 18",
    createdByKind: "agent",
  });
  // A foreign tenant row referencing currentB.id must never be read or leaked.
  await t.db.insert(schema.contextItems).values({
    orgId: otherOrgId,
    scopeType: "org",
    scopeId: otherOrgId,
    kind: "fact",
    title: "Foreign Secret",
    content: "TOP SECRET OTHER ORG DATA",
    channelIds: [],
    supersededBy: currentB.id,
    createdByKind: "job",
  });

  let body: { memories: { id: string; supersedes: string | null }[] } = { memories: [] };
  const statements = await statementsDuring(async () => {
    const res = await owner(`/api/app/organizations/${orgId}/memories`);
    expect(res.status).toBe(200);
    body = (await res.json()) as typeof body;
  });

  const viewA = body.memories.find((m) => m.id === currentA.id);
  const viewB = body.memories.find((m) => m.id === currentB.id);
  expect(viewA?.supersedes).toBe("Deploy on Mondays");
  expect(viewB?.supersedes).toBeNull();

  const supersededQuery = statements.find((s) => s.includes("superseded_by"));
  expect(supersededQuery).toBeDefined();
  expect(supersededQuery).toContain("org_id");
});
