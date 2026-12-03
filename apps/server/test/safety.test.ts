import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

async function workspace() {
  t = await createTestServer({ env: { SUPPORT_EMAIL: "ops@example.com" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const bia = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const caio = await joinByInvitation(t, owner, orgId, "caio@example.com");
  const me = async (b: typeof owner) => ((await (await b("/api/app/me")).json()) as { user: { id: string } }).user.id;
  return { owner, bia, caio, orgId, channelId, ids: { bia: await me(bia), caio: await me(caio) } };
}

test("reporting a message: once per person, and not your own", async () => {
  const w = await workspace();
  const org = `/api/app/organizations/${w.orgId}`;
  const sent = await w.caio(`${org}/channels/${w.channelId}/messages`, { json: { body: "buy now" } });
  const message = (await sent.json()) as { id: string };
  const url = `${org}/channels/${w.channelId}/messages/${message.id}/report`;
  const first = await w.bia(url, { json: { reason: "spam", note: "ads" } });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ reported: true });
  expect(await (await w.bia(url, { json: { reason: "spam" } })).json()).toEqual({ reported: false });
  expect((await w.caio(url, { json: { reason: "spam" } })).status).toBe(400);
  expect((await w.bia(url, { json: { reason: "not-a-reason" } })).status).toBe(400);
  expect((await w.bia(url, { json: { reason: "other", note: "x".repeat(5000) } })).status).toBe(413);
});

test("blocking: list, block, unblock, and a closed DM", async () => {
  const w = await workspace();
  const org = `/api/app/organizations/${w.orgId}`;
  expect((await w.bia(`${org}/blocks/${w.ids.caio}`, { method: "PUT", json: {} })).status).toBe(204);
  const listed = (await (await w.bia(`${org}/blocks`)).json()) as { blocks: { userId: string }[] };
  expect(listed.blocks.map((b) => b.userId)).toEqual([w.ids.caio]);
  const dm = await w.caio(`${org}/dms`, { json: { userId: w.ids.bia } });
  expect(dm.status).toBe(403);
  expect(await dm.json()).toMatchObject({ error: { code: "block.dm" } });
  expect((await w.bia(`${org}/blocks/${w.ids.bia}`, { method: "PUT", json: {} })).status).toBe(400);
  expect((await w.bia(`${org}/blocks/${w.ids.caio}`, { method: "DELETE" })).status).toBe(204);
  expect(((await (await w.bia(`${org}/blocks`)).json()) as { blocks: unknown[] }).blocks).toEqual([]);
  expect((await w.caio(`${org}/dms`, { json: { userId: w.ids.bia } })).status).toBeLessThan(300);
});
