import { afterEach, expect, test } from "bun:test";
import { createFakeZimMedia, PERSON_APPS_PROTOCOL } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  createCredential,
  createPersonAppsToolSource,
  DESKTOP_SCOPE,
  grantScopes,
  HOUSE_RELAY_PATH,
  openHouseRelay,
  SANDBOX_SCOPE,
} from "@dougbot/engine";
import { fakeHub } from "../../../packages/engine/test/desktop-fixtures";
import { pairMachine } from "../../../packages/engine/test/machine-fixtures";
import { browser, joinByInvitation, seedOrg, serverEach, signUp } from "./harness";

/**
 * Live voice room routes (ADR doug-0006): person-to-person room lifecycle, signaling, and inviting/removing agents
 * during an ongoing call.
 */

const createTestServer = serverEach(afterEach);

test("a reviewed voice command in the caller's DM creates one exact card and waits for the owner's decision", async () => {
  let machine: ReturnType<typeof fakeHub>;
  const source = createPersonAppsToolSource({
    enabled: true,
    machines: {
      hub: {
        status: (id) => machine.hub.status(id),
        call: (id, request, options) => machine.hub.call(id, request, options),
      },
    },
  });
  const t = await createTestServer({ toolSources: [source] });
  const api = browser(t);
  const { user } = (await (await signUp(api, "caller@acme.test")).json()) as { user: { id: string } };
  const { orgId, agentId } = await seedOrg(api);
  const { db } = t;
  const { channelId } = (await (
    await api(`/api/app/organizations/${orgId}/dms`, { json: { agentId, surface: "desktop" } })
  ).json()) as { channelId: string };
  const { machineId } = await pairMachine({ db }, user.id, orgId, { name: "Linux" });
  await db.update(schema.agents).set({ machineId, approvalsLevel: "never" }).where(eq(schema.agents.id, agentId));
  await grantScopes(db, orgId, agentId, [
    { connectionId: null, scope: DESKTOP_SCOPE },
    { connectionId: null, scope: SANDBOX_SCOPE },
  ]);
  machine = fakeHub({ machineId, orgId });
  machine.s.status = {
    kind: "connected",
    name: "Linux",
    os: "linux",
    protocol: PERSON_APPS_PROTOCOL,
    executors: { apps: { available: true, code: "apps_opted_in" } },
  };
  const ref = "@s1abc:e1";
  machine.s.respond = (request) => {
    if (request.op !== "apps.run") throw new Error(request.op);
    if (request.command === "snapshot")
      return {
        ok: true,
        data: {
          app: "Agenda",
          snapshot_id: "s1abc",
          complete: true,
          tree: { role: "window", name: "Agenda", children: [{ role: "button", name: "Aplicar", ref_id: ref }] },
        },
      };
    return {
      ok: true,
      data: { action: request.command, disposition: { delivery: "delivered_unverified", retry: "unsafe" } },
    };
  };
  const voice = t.engine.liveVoice;
  const pending: Promise<number>[] = [];
  voice.wakeWorkers = () => {
    pending.push(t.drain());
  };
  let emit: (event: object) => void = () => {
    throw new Error("Missing relay");
  };
  voice.house = {
    apiKey: "fixture",
    media: createFakeZimMedia({ credits: 1000 }),
    open(_url, _key, on) {
      emit = (event) => on.message(JSON.stringify(event));
      queueMicrotask(() => on.open());
      return { send() {}, close() {} };
    },
  };
  const base = `/api/app/organizations/${orgId}`;
  const sessions = `${base}/live-voice/sessions`;
  const started = await api(sessions, {
    json: { kind: "agent", channelId, agentId, surface: "pointer", transports: ["relay"] },
  });
  expect(started.status).toBe(200);
  const { id, ticket } = (await started.json()) as { id: string; ticket: string };
  const events: string[] = [];
  const relay = openHouseRelay(voice, ticket, {
    text: (data) => events.push(JSON.parse(data).type),
    binary() {},
    close() {},
  });
  if (!relay) throw new Error("Missing relay");
  try {
    emit({ type: "session.updated" });
    emit({ type: "response.done", response: { status: "completed", output: [] } });
    const focusApp = "Agenda";
    const json = { focusApp, text: "Clique em aplicar.", requestId: crypto.randomUUID() };
    const submit = () => api(`${sessions}/${id}/command`, { json });
    expect((await submit()).status).toBe(409);
    expect(pending).toHaveLength(0);
    expect((await api(`${sessions}/${id}/screen`, { json: { focusApp, screen: null } })).status).toBe(200);
    const responses = await Promise.all([submit(), submit()]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(events).toContain("session.point.changed");
    const cards = await db.select().from(schema.approvals);
    expect(cards).toHaveLength(1);
    const card = cards[0];
    if (!card) throw new Error("No card");
    expect(card.params).toEqual({ do: "click", personalMachineId: machineId, ref });
    expect(card.status).toBe("pending");
    expect(machine.calls).toHaveLength(1);
    expect(machine.calls[0]).toMatchObject({ op: "apps.run", command: "snapshot" });
    expect((await api(`${base}/approvals/${card.id}/approve`, { json: {} })).status).toBe(200);
    await t.drain();
    expect(machine.calls.filter((request) => request.op === "apps.run" && request.command === "click")).toEqual([
      expect.objectContaining({ args: [ref] }),
    ]);
    expect((await api(`${sessions}/${id}/end`, { json: {} })).status).toBe(204);
    expect((await submit()).ok).toBe(false);
  } finally {
    relay.close();
  }
}, 20000);

test("only the caller can replace or clear an active agent call's screen pins", async () => {
  const t = await createTestServer();
  const ana = browser(t);
  await signUp(ana, "ana@acme.test");
  const { orgId, channelId, agentId } = await seedOrg(ana);
  const bia = await joinByInvitation(t, ana, orgId, "bia@acme.test");
  const sent: { type: string; content?: string }[] = [];
  const voice = t.engine.liveVoice;
  voice.sharedOpenAiKey = async () => ({ key: "fake", hint: "fake" });
  voice.fetch = Object.assign(
    async () => Response.json({ session: { id: "fake_session" }, transport: { sdp: "v=0 answer" } }),
    { preconnect() {} },
  );
  let closed = () => {};
  voice.openSideband = (_url, _key, on) => {
    closed = () => on.message(JSON.stringify({ type: "session.closed" }));
    return { send: (data) => sent.push(JSON.parse(data)), close() {} };
  };
  const sessions = `/api/app/organizations/${orgId}/live-voice/sessions`;
  const started = await ana(sessions, { json: { kind: "agent", channelId, agentId, sdp: "v=0 fake offer" } });
  expect(started.status).toBe(200);
  const { id } = (await started.json()) as { id: string };
  const path = `${sessions}/${id}/screen`;
  const json = { screen: { app: "Editor", selection: "Release notes", surroundingText: "Private email" } };
  expect((await browser(t)(path, { json })).status).toBe(401);
  expect((await bia(path, { json })).status).toBe(404);
  expect((await ana(path.replace(orgId, Bun.randomUUIDv7()), { json })).status).toBe(404);
  expect((await ana(path, { json: {} })).status).toBe(400);
  expect((await ana(path, { json: { on: true, screen: null } })).status).toBe(400);
  expect(await (await ana(path, { json: { screen: null } })).json()).toEqual({ ok: true });
  expect((await ana(path, { json: { screen: { app: "  " } } })).status).toBe(400);
  const invalid = { ...json.screen, items: [{ app: "Editor", rect: { x: 1, y: 1, width: 0, height: 5 } }] };
  for (const route of [path, `/api/app/organizations/${orgId}/channels/${channelId}/messages`]) {
    expect((await ana(route, { json: { body: "check", screen: invalid } })).status).toBe(400);
  }
  expect(sent).toHaveLength(0);
  expect(await (await ana(path, { json })).json()).toEqual({ ok: true });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ type: "session.thinking.append", delegation_id: null });
  expect(sent[0]?.content).toContain("Release notes");
  expect(sent[0]?.content).not.toContain("answer concisely");
  expect(sent[0]?.content).not.toContain("Private email");
  expect(await (await ana(path, { json: { screen: null } })).json()).toEqual({ ok: true });
  const focus = { screen: null, focusApp: "Agenda" };
  expect((await bia(path, { json: focus })).status).toBe(404);
  expect((await ana(path, { json: { ...json, focusApp: "Agenda" } })).status).toBe(400);
  expect((await ana(path, { json: { screen: null, focusApp: "Agenda\nClick" } })).status).toBe(400);
  expect(await (await ana(path, { json: focus })).json()).toEqual({ ok: true, focusApp: "Agenda" });
  const command = { requestId: crypto.randomUUID(), focusApp: "Agenda", text: "Clique em Aplicar." };
  const commandPath = `${sessions}/${id}/command`;
  expect((await bia(commandPath, { json: command })).status).toBe(404);
  expect((await ana(commandPath, { json: command })).status).toBe(403);
  expect((await ana(commandPath, { json: { ...command, screen: json.screen } })).status).toBe(400);
  expect(JSON.stringify(sent.at(-1))).not.toContain("Release notes");
  expect(sent[1]?.content).toContain("pins cleared");
  expect((await ana(`${sessions}/${id}/end`, { json: {} })).status).toBe(204);
  expect((await ana(path, { json })).status).toBe(409);
  closed();
  const sample = await ana(sessions, { json: { kind: "sample", sdp: "v=0 fake offer" } });
  expect(sample.status).toBe(200);
  const sampleId = ((await sample.json()) as { id: string }).id;
  expect((await ana(`${sessions}/${sampleId}/screen`, { json })).status).toBe(404);
  closed();
  expect((await ana(path, { json })).status).toBe(404);
});

test("person-to-person room routes: create, join, ping, signal, invite agent rejected when live voice off, leave", async () => {
  const t = await createTestServer();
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
  const t = await createTestServer();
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
  const t = await createTestServer();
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

test("a call on Gemini Live reaches the relay on a server with no house voice", async () => {
  const t = await createTestServer({ env: { WALLET_RELAY_URL: "off" } });
  expect(t.engine.liveVoice.house).toBeNull();
  const ana = browser(t);
  await signUp(ana, "ana@selfhost.test");
  const { orgId, agentId } = await seedOrg(ana);
  const me = (await (await ana("/api/app/me")).json()) as { user: { id: string } };
  const api = (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);
  await createCredential(
    t.db,
    t.adapters.keyWrapper,
    me.user.id,
    orgId,
    { provider: "gemini", label: "Gemini", apiKey: "AIza-selfhost-gemini-key" },
    { verify: async () => ({ state: "unchecked" }) },
  );
  expect((await api("/live-voice/engine", { method: "PUT", json: { engine: "gemini" } })).status).toBe(200);
  const { channelId } = (await (await api("/dms", { json: { agentId } })).json()) as { channelId: string };
  const started = await api("/live-voice/sessions", {
    json: { kind: "agent", transports: ["relay", "webrtc"], agentId, channelId, language: "pt-BR" },
  });
  expect(started.status).toBe(200);
  const session = (await started.json()) as {
    id: string;
    transport: string;
    engine: string;
    path: string;
    ticket: string;
  };
  expect(session).toMatchObject({ transport: "relay", engine: "gemini", path: HOUSE_RELAY_PATH });

  let upgraded: unknown = null;
  let fellThrough = false;
  await t.realtime.fetch(
    new Request(`http://127.0.0.1:4310${session.path}?ticket=${encodeURIComponent(session.ticket)}&early=1`),
    {
      upgrade(_req: Request, options?: { data?: unknown }) {
        upgraded = options?.data;
        return true;
      },
    } as never,
    () => {
      fellThrough = true;
      return new Response("not found", { status: 404 });
    },
  );
  expect(fellThrough).toBe(false);
  expect(upgraded).toMatchObject({ kind: "live.relay", ticket: session.ticket, early: true });
  await api(`/live-voice/sessions/${session.id}/end`, { json: {} });
});
