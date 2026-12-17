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
  // The current session (now the reopened one) isn't reopened again and carries the visible history count.
  const after = (await (await api(`/channels/${channelId}/sessions`)).json()) as {
    sessions: { id: string | null; current: boolean; messages: number; ownMessages: number }[];
  };
  expect(after.sessions).toHaveLength(3);
  const currentSession = after.sessions.find((s) => s.current);
  expect(currentSession).toMatchObject({ messages: 1, ownMessages: 0 });
  const current = currentSession?.id as string;
  expect((await api(`/channels/${channelId}/sessions/${current}/reopen`, { json: {} })).status).toBe(404);

  // A tab's name (addendum 2026-12-11): the reopened first conversation's tab, said by its newest session.
  const named = await api(`/channels/${channelId}/sessions/${current}/title`, {
    method: "PUT",
    json: { title: "Relatório da semana" },
  });
  expect(named.status).toBe(200);
  expect(((await named.json()) as { session: { name: string | null } }).session.name).toBe("Relatório da semana");
  const listed = (await (await api(`/channels/${channelId}/sessions`)).json()) as {
    sessions: { id: string | null; name: string | null }[];
  };
  expect(listed.sessions.find((s) => s.id === null)?.name).toBe("Relatório da semana");
  expect(
    (await api(`/channels/${channelId}/sessions/${current}/title`, { method: "PUT", json: { title: "x".repeat(81) } }))
      .status,
  ).toBe(400);
});

test("phone calls: readiness, the person's own number, and a request without a line", async () => {
  t = await createTestServer();
  const b = browser(t);
  await signUp(b, "ana@acme.test");
  const { orgId } = await seedOrg(b);
  const ready = await b(`/api/app/organizations/${orgId}/phone-calls/ready`);
  expect(await ready.json()).toMatchObject({
    state: "no_line",
    canSetUp: true,
    myNumber: null,
    source: "none",
    canTakeOver: false,
  });

  expect((await b("/api/app/account/phone", { method: "PUT", json: { number: "11 9" } })).status).toBe(400);
  const saved = await b("/api/app/account/phone", { method: "PUT", json: { number: "+55 11 99999-0101" } });
  expect(await saved.json()).toEqual({ number: "+5511999990101" });
  expect(await (await b("/api/app/account/phone")).json()).toEqual({ number: "+5511999990101" });

  const asked = await b(`/api/app/organizations/${orgId}/phone-calls`, { json: { target: "me" } });
  expect(asked.status).toBe(400);
  expect(((await asked.json()) as { error: { code: string } }).error.code).toBe("phone.no_line");
});

test("person DMs and agentless channels refuse sessions and agent calls, but allow person-to-person voice rooms", async () => {
  t = await createTestServer();
  const ana = browser(t);
  await signUp(ana, "ana@acme.test");
  const { orgId, agentId } = await seedOrg(ana);
  const api = (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);

  // Add a second person and open a person-to-person DM plus an agentless channel.
  const { url } = (await (await api("/invitations", { json: { email: "bia@acme.test", role: "member" } })).json()) as {
    url: string;
  };
  const bia = browser(t);
  await signUp(bia, "bia@acme.test");
  await bia(`/api/app/invitations/${url.split("/invite/")[1]}/accept`, { json: {} });
  const { members } = (await (await api("/members")).json()) as { members: { userId: string; email: string }[] };
  const biaId = members.find((m) => m.email === "bia@acme.test")?.userId as string;

  const { channelId: personDmId } = (await (await api("/dms", { json: { userId: biaId } })).json()) as {
    channelId: string;
  };
  const peopleOnly = (await (
    await api("/channels", { json: { name: "so-pessoas", visibility: "public" } })
  ).json()) as { id: string };

  // Starting a session is refused in both human-only conversations.
  const dmSession = await api(`/channels/${personDmId}/sessions`, { json: {} });
  expect(dmSession.status).toBe(400);
  expect(((await dmSession.json()) as { error: { code: string } }).error.code).toBe("session.no_agent");

  const chSession = await api(`/channels/${peopleOnly.id}/sessions`, { json: {} });
  expect(chSession.status).toBe(400);
  expect(((await chSession.json()) as { error: { code: string } }).error.code).toBe("session.no_agent");

  // Agent-only live voice calls are refused in human-only conversations.
  const agentCallInDm = await api("/live-voice/sessions", {
    json: { kind: "agent", agentId, channelId: personDmId, sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1" },
  });
  expect(agentCallInDm.status).toBe(400);
  expect(((await agentCallInDm.json()) as { error: { code: string } }).error.code).toBe("live_voice.no_agent");

  const agentRoomInDm = await api(`/channels/${personDmId}/live-room`, { json: { agentIds: [agentId] } });
  expect(agentRoomInDm.status).toBe(400);
  expect(((await agentRoomInDm.json()) as { error: { code: string } }).error.code).toBe("live_room.no_agents");

  // Regular person-to-person audio calls (`agentIds: []`) stay allowed.
  const p2pRoom = await api(`/channels/${personDmId}/live-room`, { json: { agentIds: [] } });
  expect(p2pRoom.status).toBe(200);
  expect(((await p2pRoom.json()) as { agentIds: string[] }).agentIds).toEqual([]);
});
