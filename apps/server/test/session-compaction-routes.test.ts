import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/**
 * "Nova sessão" as the apps call it (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-11-21): who started a
 * session, the closed one's summary state, and the phone app's way back to an earlier one.
 */

let t: TestServer;
afterEach(() => t.close());

test("a new session names who started it, the closed one waits for its summary, and the phone reopens one", async () => {
  t = await createTestServer();
  const b = browser(t);
  await signUp(b, "ana@acme.test");
  const { orgId, agentId } = await seedOrg(b);
  const api = (path: string, init?: Parameters<typeof b>[1]) => b(`/api/app/organizations/${orgId}${path}`, init);
  const { channelId } = (await (await api("/dms", { json: { agentId } })).json()) as { channelId: string };
  await api(`/channels/${channelId}/messages`, { json: { body: "Primeira conversa" } });
  await new Promise((r) => setTimeout(r, 15));

  const started = (await (await api(`/channels/${channelId}/sessions`, { json: {} })).json()) as {
    session: { startedBy: { name: string } | null; summary: unknown };
  };
  expect(started.session.startedBy?.name).toBeTruthy();
  expect(started.session.summary).toBeNull();
  type Listed = { id: string | null; current: boolean; summary: { status: string } | null };
  const list = async () =>
    ((await (await api(`/channels/${channelId}/sessions`)).json()) as { sessions: Listed[] }).sessions;
  const [, first] = await list();
  expect(first).toMatchObject({ id: null, current: false, summary: { status: "pending" } });

  // The phone app's call: back to the first session.
  const back = await api(`/channels/${channelId}/sessions/current`, { method: "PUT", json: { id: null } });
  expect(back.status).toBe(200);
  expect((await list()).filter((s) => s.current)).toHaveLength(1);
  expect(await list()).toHaveLength(3);
});
