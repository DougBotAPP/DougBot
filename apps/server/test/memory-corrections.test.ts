import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { consolidateItem } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t.close());

const before = "A Aurora tem 30 dias para pagar.";
const after = "A Aurora tem 15 dias para pagar.";

async function fixture(agent = false) {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const { item } = await consolidateItem(t.db, {
    orgId,
    kind: "fact",
    scopeType: agent ? "agent" : "org",
    scopeId: agent ? agentId : orgId,
    agentId: agent ? agentId : null,
    content: before,
    channelIds: [channelId],
  });
  const [m] = await t.db
    .insert(schema.messages)
    .values({
      orgId,
      channelId,
      authorType: "agent",
      authorAgentId: agentId,
      agentRunId: Bun.randomUUIDv7(),
      body: "A Aurora paga em 30 dias.",
      meta: { origins: [{ text: "30 dias", origin: { kind: "memory", id: item.id } }] },
    })
    .returning();
  const root = `/api/app/organizations/${orgId}`;
  const source = `${root}/messages/${m?.id}/memories/${item.id}`;
  const list = async (viewer: typeof owner) =>
    ((await (await viewer(`${root}/proposals`)).json()) as { proposals: { id: string; status: string }[] }).proposals;
  const read = async () => t.db.select().from(schema.contextItems).where(eq(schema.contextItems.orgId, orgId));
  return { owner, member, orgId, channelId, agentId, root, source, list, read, item };
}

test("a member requests review on one exact team memory, only the reviewer can apply it and the cited version survives", async () => {
  const { owner, member, orgId, root, source, list, read, item } = await fixture();
  const other = await joinByInvitation(t, owner, orgId, "caio@example.com");
  const response = await member(source);
  expect(response.status).toBe(200);
  const src = (await response.json()) as { base: string };
  expect(src).toMatchObject({ text: before, agent: null, pending: null, restricted: true });
  const json = { base: src.base, text: after };
  expect((await member(source.replace(item.id, Bun.randomUUIDv7()))).status).toBe(404);
  expect((await member(source, { json: { ...json, text: before } })).status).toBe(400);
  expect((await member(source, { json: { ...json, text: "senha=12345678" } })).status).toBe(400);
  const sent = await member(source, { json });
  expect(sent.status).toBe(200);
  const { proposalId } = (await sent.json()) as { proposalId: string };
  expect((await member(source, { json })).status).toBe(409);
  expect(await (await member(source)).json()).toMatchObject({ text: before, pending: after });
  expect(await list(other)).toHaveLength(0);
  expect(await list(member)).toMatchObject([{ id: proposalId, canDecide: false }]);
  expect(await list(owner)).toMatchObject([
    { id: proposalId, before, after, target: { type: "memory" }, canDecide: true },
  ]);
  const accept = `${root}/proposals/${proposalId}/accept`;
  expect((await member(accept, { json: {} })).status).toBe(403);
  expect((await owner(accept, { json: { text: "An unreviewed rewrite" } })).status).toBe(400);
  expect((await read()).map((i) => i.content)).toEqual([before]);
  expect((await owner(accept, { json: {} })).status).toBe(200);
  const items = await read();
  const active = items.find((i) => i.status === "active");
  expect(active).toMatchObject({ content: after, channelIds: item.channelIds, scopeId: item.scopeId, version: 2 });
  expect(items.find((i) => i.id === item.id)?.supersededBy).toBe(active?.id);
  expect(await (await member(source)).json()).toMatchObject({
    text: before,
    current: false,
    base: null,
    pending: null,
  });
});

test("rejecting an agent memory teaches no lesson, and a change made during review wins", async () => {
  const { owner, root, source, list, read, item } = await fixture(true);
  const { base } = (await (await owner(source)).json()) as { base: string };
  const propose = async () =>
    ((await (await owner(source, { json: { base, text: after } })).json()) as { proposalId: string }).proposalId;
  const first = await propose();
  expect((await owner(`${root}/proposals/${first}/refuse`, { json: {} })).status).toBe(200);
  expect((await read()).map((i) => i.content)).toEqual([before]);
  const second = await propose();
  const text = "Pagamento em 10 dias.";
  expect((await owner(`${root}/memories/${item.id}`, { method: "PATCH", json: { text } })).status).toBe(200);
  expect((await list(owner)).find((r) => r.id === second)).toMatchObject({ stale: true, canDecide: false });
  expect((await owner(`${root}/proposals/${second}/accept`, { json: {} })).status).toBe(409);
  expect((await read()).filter((i) => i.status === "active").map((i) => i.content)).toEqual([text]);
});

test("access to the answer or reviewer role alone never grants access to the source or suggestion", async () => {
  const { owner, member, source, root, list, item } = await fixture();
  const { base } = (await (await member(source)).json()) as { base: string };
  const { proposalId } = (await (await member(source, { json: { base, text: after } })).json()) as {
    proposalId: string;
  };
  await t.db
    .update(schema.contextItems)
    .set({ channelIds: [Bun.randomUUIDv7()] })
    .where(eq(schema.contextItems.id, item.id));
  expect((await member(source)).status).toBe(404);
  expect((await owner(source)).status).toBe(404);
  expect((await member(source, { json: { base, text: after } })).status).toBe(404);
  expect(await list(owner)).toHaveLength(0);
  expect((await owner(`${root}/proposals/${proposalId}/accept`, { json: {} })).status).toBe(403);
});
