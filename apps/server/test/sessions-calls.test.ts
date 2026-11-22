import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/**
 * The routes of "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md) and of asking the Doug for a phone call
 * (docs/adr/doug-0055-redesign-vidro.md), as the web and the phone app call them.
 */

let t: TestServer;
afterEach(() => t.close());

test("a DM's sessions: start one, list them, read and reopen the first", async () => {
  t = await createTestServer();
  const b = browser(t);
  await signUp(b, "ana@acme.test");
  const { orgId, agentId } = await seedOrg(b);
  const api = (path: string, init?: Parameters<typeof b>[1]) => b(`/api/app/organizations/${orgId}${path}`, init);
  const { channelId } = (await (await api("/dms", { json: { agentId } })).json()) as { channelId: string };
  expect(await (await api(`/channels/${channelId}/sessions`)).json()).toEqual({ sessions: [] });
  await api(`/channels/${channelId}/messages`, { json: { body: "Primeira conversa" } });
  await new Promise((r) => setTimeout(r, 15));

  const started = await api(`/channels/${channelId}/sessions`, { json: {} });
  expect(started.status).toBe(200);
  expect(((await started.json()) as { session: { current: boolean } }).session.current).toBe(true);

  const { sessions } = (await (await api(`/channels/${channelId}/sessions`)).json()) as {
    sessions: { id: string | null; current: boolean; title: string | null }[];
  };
  expect(sessions.map((s) => [s.id === null, s.current, s.title])).toEqual([
    [false, true, null],
    [true, false, "Primeira conversa"],
  ]);
  const first = (await (await api(`/channels/${channelId}/sessions/first/messages`)).json()) as {
    messages: { body: string }[];
  };
  expect(first.messages.map((m) => m.body)).toEqual(["Primeira conversa"]);
  expect((await api(`/channels/${channelId}/sessions/first/reopen`, { json: {} })).status).toBe(200);
  // The current session (now the reopened one) isn't reopened again.
  const after = (await (await api(`/channels/${channelId}/sessions`)).json()) as {
    sessions: { id: string | null; current: boolean }[];
  };
  expect(after.sessions).toHaveLength(3);
  const current = after.sessions.find((s) => s.current)?.id as string;
  expect((await api(`/channels/${channelId}/sessions/${current}/reopen`, { json: {} })).status).toBe(404);
});

test("phone calls: readiness, the person's own number, and a request without a line", async () => {
  t = await createTestServer();
  const b = browser(t);
  await signUp(b, "ana@acme.test");
  const { orgId } = await seedOrg(b);
  const ready = await b(`/api/app/organizations/${orgId}/phone-calls/ready`);
  expect(await ready.json()).toEqual({ state: "no_line", canSetUp: true, myNumber: null });

  expect((await b("/api/app/account/phone", { method: "PUT", json: { number: "11 9" } })).status).toBe(400);
  const saved = await b("/api/app/account/phone", { method: "PUT", json: { number: "+55 11 99999-0101" } });
  expect(await saved.json()).toEqual({ number: "+5511999990101" });
  expect(await (await b("/api/app/account/phone")).json()).toEqual({ number: "+5511999990101" });

  const asked = await b(`/api/app/organizations/${orgId}/phone-calls`, { json: { target: "me" } });
  expect(asked.status).toBe(400);
  expect(((await asked.json()) as { error: { code: string } }).error.code).toBe("phone.no_line");
});
