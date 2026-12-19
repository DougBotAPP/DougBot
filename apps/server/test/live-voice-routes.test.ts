import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

/**
 * Live voice room routes (ADR doug-0006): person-to-person room lifecycle, signaling, and inviting/removing agents
 * during an ongoing call.
 */

let t: TestServer;
afterEach(() => t.close());

test("person-to-person room routes: create, join, ping, signal, invite agent rejected when live voice off, leave", async () => {
  t = await createTestServer();
  const ana = browser(t);
  await signUp(ana, "ana@acme.test");
  const { orgId, agentId } = await seedOrg(ana);
  const apiAna = (path: string, init?: Parameters<typeof ana>[1]) =>
    ana(`/api/app/organizations/${orgId}${path}`, init);

  // Add Bia to the workspace via invitation (opens sign-up on a closed server).
  const bia = await joinByInvitation(t, ana, orgId, "bia@acme.test");
  const biaMe = (await (await bia("/api/app/me")).json()) as { user: { id: string } };
  const apiBia = (path: string, init?: Parameters<typeof bia>[1]) =>
    bia(`/api/app/organizations/${orgId}${path}`, init);

  // Open a person-to-person DM between Ana and Bia.
  const dmRes = await apiAna("/dms", { json: { userId: biaMe.user.id } });
  expect(dmRes.status).toBe(200);
  const { channelId } = (await dmRes.json()) as { channelId: string };

  // Ana starts a person-to-person call in the DM (no live voice key needed).
  const startRes = await apiAna(`/channels/${channelId}/live-room`, {
    json: { agentIds: [], language: "pt-BR" },
  });
  expect(startRes.status).toBe(200);
  const room = (await startRes.json()) as { id: string; hostUserId: string; agentIds: string[]; people: unknown[] };
  expect(room.agentIds).toEqual([]);
  expect(room.people).toHaveLength(1);

  // Bia sees the live room on the channel and joins from the phone.
  const peek = (await (await apiBia(`/channels/${channelId}/live-room`)).json()) as { room: { id: string } | null };
  expect(peek.room?.id).toBe(room.id);

  const joinRes = await apiBia(`/channels/${channelId}/live-room`, {
    json: { agentIds: [], phone: true },
  });
  expect(joinRes.status).toBe(200);
  const joined = (await joinRes.json()) as { id: string; hostUserId: string; people: unknown[] };
  expect(joined.id).toBe(room.id);
  expect(joined.people).toHaveLength(2);
  // Ana is on desktop/web, Bia is on phone: Ana stays host.
  expect(joined.hostUserId).toBe(room.hostUserId);

  // WebRTC signaling between Ana and Bia succeeds.
  const sigRes = await apiAna(`/live-rooms/${room.id}/signal`, {
    json: { to: biaMe.user.id, data: { kind: "desc", description: { type: "offer", sdp: "v=0" } } },
  });
  expect(sigRes.status).toBe(204);

  // Ping keeps both in the room.
  const pingRes = await apiBia(`/live-rooms/${room.id}/ping`, { json: {} });
  expect(pingRes.status).toBe(200);

  // Inviting an agent when workspace live voice is off fails with 400 live_voice.off.
  const addOff = await apiAna(`/live-rooms/${room.id}/agents`, { json: { agentIds: [agentId] } });
  expect(addOff.status).toBe(400);
  expect(((await addOff.json()) as { error: { code: string } }).error.code).toBe("live_voice.off");

  // Removing a non-present agent is idempotent 200.
  const remRes = await apiAna(`/live-rooms/${room.id}/agents/${agentId}`, { method: "DELETE" });
  expect(remRes.status).toBe(200);

  // Both leave: the room ends.
  expect((await apiAna(`/live-rooms/${room.id}/leave`, { json: {} })).status).toBe(204);
  expect((await apiBia(`/live-rooms/${room.id}/leave`, { json: {} })).status).toBe(204);
  const after = (await (await apiAna(`/channels/${channelId}/live-room`)).json()) as { room: unknown };
  expect(after.room).toBeNull();

  // OpenAPI exposes the new agent invite/remove and call screen/stage paths.
  const doc = (await (await t.app.request("/api/openapi.json")).json()) as { paths: Record<string, unknown> };
  expect(doc.paths["/app/organizations/{orgId}/live-rooms/{roomId}/agents"]).toBeTruthy();
  expect(doc.paths["/app/organizations/{orgId}/live-rooms/{roomId}/agents/{agentId}"]).toBeTruthy();
  expect(doc.paths["/app/organizations/{orgId}/live-rooms/{roomId}/screen"]).toBeTruthy();
  expect(doc.paths["/app/organizations/{orgId}/live-rooms/{roomId}/stage"]).toBeTruthy();
  expect(doc.paths["/app/organizations/{orgId}/live-voice/sessions/{sessionId}/screen"]).toBeTruthy();
  expect(doc.paths["/app/organizations/{orgId}/live-voice/sessions/{sessionId}/stage"]).toBeTruthy();
});

test("room screen and stage routes validate agent presence and clear stage", async () => {
  t = await createTestServer();
  const ana = browser(t);
  await signUp(ana, "ana@acme.test");
  const { orgId, channelId, agentId } = await seedOrg(ana);
  const api = (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);

  const started = await api(`/channels/${channelId}/live-room`, { json: { agentIds: [] } });
  expect(started.status).toBe(200);
  const room = (await started.json()) as { id: string; screenAgentIds: string[]; stageWork: unknown };
  expect(room.screenAgentIds).toEqual([]);
  expect(room.stageWork).toBeNull();

  // Toggling screen for an agent not in the room fails with 404 live_voice.no_agent.
  const missing = await api(`/live-rooms/${room.id}/screen`, { json: { agentId, on: true } });
  expect(missing.status).toBe(404);
  expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("live_voice.no_agent");

  // Dismissing an empty stage is idempotent 200.
  const cleared = await api(`/live-rooms/${room.id}/stage`, { method: "DELETE" });
  expect(cleared.status).toBe(200);
  expect(((await cleared.json()) as { stageWork: unknown }).stageWork).toBeNull();

  // Unknown 1:1 session returns 404.
  const missingSess = await api(`/live-voice/sessions/${Bun.randomUUIDv7()}/screen`, { json: { on: true } });
  expect(missingSess.status).toBe(404);

  expect((await api(`/live-rooms/${room.id}/leave`, { json: {} })).status).toBe(204);
});

test("a long meeting through the app: long speech is taken whole, and the notes carry the transcript as a file", async () => {
  t = await createTestServer();
  const ana = browser(t);
  await signUp(ana, "ana@acme.test");
  const { orgId, channelId } = await seedOrg(ana);
  const me = (await (await ana("/api/app/me")).json()) as { user: { id: string } };
  const api = (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);
  const started = await api(`/channels/${channelId}/live-room`, { json: { agentIds: [] } });
  const room = (await started.json()) as { id: string };

  // Minutes of speech without a pause come as one line, well past what one line used to hold.
  const speech = (mark: string) => `${mark} ${"seguimos falando do projeto sem parar ".repeat(250)}`;
  for (const mark of ["COMEÇO", "MEIO", "FIM"]) {
    const said = await api(`/live-rooms/${room.id}/lines`, {
      json: { lines: [{ who: { type: "person", id: me.user.id }, text: speech(mark) }] },
    });
    expect(said.status).toBe(204);
  }
  // An ask carries the call's latest lines: past 4,000 characters it still gets through to the room (which has no
  // agent here, so that is what refuses it).
  const asked = await api(`/live-rooms/${room.id}/ask`, {
    json: { agentId: Bun.randomUUIDv7(), ask: speech("PEDIDO"), delegationId: "item_1" },
  });
  expect(asked.status).toBe(404);
  expect((await api(`/live-rooms/${room.id}/end`, { json: {} })).status).toBe(200);

  const { messages } = (await (await api(`/channels/${channelId}/messages`)).json()) as {
    messages: { body: string; meta: { liveRoom?: unknown; artifacts?: { id: string }[] } }[];
  };
  const notes = messages.find((m) => m.meta.liveRoom);
  const fileId = notes?.meta.artifacts?.[0]?.id;
  expect(notes?.body).toContain(`(artifact ${fileId})`);
  expect(notes?.body).toContain("COMEÇO");
  const file = await api(`/artifacts/${fileId}`);
  expect(file.status).toBe(200);
  const text = ((await file.json()) as { content: { text?: string } }).content.text ?? "";
  for (const mark of ["COMEÇO", "MEIO", "FIM"]) expect(text).toContain(mark);
  expect(text.length).toBeGreaterThan(speech("MEIO").length * 3 - 200);
});
