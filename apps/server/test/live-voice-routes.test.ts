import { afterEach, expect, test } from "bun:test";
import { createCredential, HOUSE_RELAY_PATH } from "@dougbot/engine";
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

  // OpenAPI exposes the new agent invite/remove paths.
  const doc = (await (await t.app.request("/api/openapi.json")).json()) as { paths: Record<string, unknown> };
  expect(doc.paths["/app/organizations/{orgId}/live-rooms/{roomId}/agents"]).toBeTruthy();
  expect(doc.paths["/app/organizations/{orgId}/live-rooms/{roomId}/agents/{agentId}"]).toBeTruthy();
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

test("Gemini Live relay upgrades on servers without house voice (self-host / Mac / Windows) including mobile clients", async () => {
  // No EMPIRIO_API_KEY and no wallet relay: `liveVoice.house` is null, only `liveVoice.gemini` exists.
  t = await createTestServer({ env: { WALLET_RELAY_URL: "off" } });
  const ana = browser(t);
  await signUp(ana, "ana@selfhost.test");
  const { orgId, agentId } = await seedOrg(ana);
  const me = (await (await ana("/api/app/me")).json()) as { user: { id: string } };
  const api = (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);

  // Add the workspace's own Gemini key and pick Gemini Live.
  await createCredential(
    t.db,
    t.adapters.keyWrapper,
    me.user.id,
    orgId,
    {
      provider: "gemini",
      label: "Gemini",
      apiKey: "AIza-selfhost-gemini-key",
    },
    { verify: async () => ({ state: "unchecked" }) },
  );
  const engRes = await api("/live-voice/engine", { method: "PUT", json: { engine: "gemini" } });
  expect(engRes.status).toBe(200);
  const view = (await engRes.json()) as { state: string; engine: string; house: unknown; gemini: { paidBy: string } };
  expect(view.state).toBe("ok");
  expect(view.engine).toBe("gemini");
  expect(view.house).toBeNull();
  expect(view.gemini).toEqual({ paidBy: "own" });

  // Open an agent DM and start a call as the mobile app (`X-Agentes-Client: mobile`, no Origin) with relay transport.
  const dmRes = await api("/dms", { json: { agentId } });
  const { channelId } = (await dmRes.json()) as { channelId: string };
  const sessRes = await api("/live-voice/sessions", {
    headers: { "X-Agentes-Client": "mobile" },
    json: {
      kind: "agent",
      transports: ["relay", "webrtc"],
      agentId,
      channelId,
      language: "pt-BR",
    },
  });
  expect(sessRes.status).toBe(200);
  const session = (await sessRes.json()) as {
    transport: string;
    id: string;
    ticket: string;
    path: string;
    engine: string;
    sampleRate: number;
    inputSampleRate: number;
  };
  expect(session.transport).toBe("relay");
  expect(session.engine).toBe("gemini");
  expect(session.path).toBe(HOUSE_RELAY_PATH);
  expect(session.sampleRate).toBe(24_000);
  expect(session.inputSampleRate).toBe(16_000);

  // The relay WebSocket upgrade must accept the ticket even when `liveVoice.house` is null.
  let upgraded: unknown = null;
  const fakeBunServer = {
    upgrade(_req: Request, opts?: { data?: unknown }) {
      upgraded = opts?.data ?? true;
      return true;
    },
  };
  let fellThrough = false;
  const upgradeRes = await t.realtime.fetch(
    new Request(`http://127.0.0.1:4310${session.path}?ticket=${encodeURIComponent(session.ticket)}&early=1`, {
      headers: { "X-Agentes-Client": "mobile" },
    }),
    fakeBunServer as never,
    () => {
      fellThrough = true;
      return new Response("not found", { status: 404 });
    },
  );
  expect(fellThrough).toBe(false);
  expect(upgradeRes).toBeUndefined();
  expect(upgraded).toMatchObject({ kind: "live.relay", ticket: session.ticket, early: true });

  // Clean up the session.
  await api(`/live-voice/sessions/${session.id}/end`, { json: {} });
});

test("E2E Q&A: mobile client talks binary PCM16 over real WebSocket to self-host server on Gemini Live (no house voice)", async () => {
  t = await createTestServer({ env: { WALLET_RELAY_URL: "off" } });
  const ana = browser(t);
  await signUp(ana, "ana@qa-selfhost.test");
  const { orgId, agentId } = await seedOrg(ana);
  const me = (await (await ana("/api/app/me")).json()) as { user: { id: string } };
  const api = (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);

  await createCredential(
    t.db,
    t.adapters.keyWrapper,
    me.user.id,
    orgId,
    { provider: "gemini", label: "Gemini", apiKey: "AIza-qa-e2e-key" },
    { verify: async () => ({ state: "unchecked" }) },
  );
  expect((await api("/live-voice/engine", { method: "PUT", json: { engine: "gemini" } })).status).toBe(200);
  const { channelId } = (await (await api("/dms", { json: { agentId } })).json()) as { channelId: string };

  // Wire a fake Gemini upstream inside the real server so we test real HTTP + real Bun WebSocket + real binary PCM16.
  const geminiReceived: Record<string, unknown>[] = [];
  type UpstreamOn = { open?(): void; message(data: string): void; close(): void };
  let geminiHandlers: UpstreamOn | null = null;
  expect(t.engine.liveVoice.house).toBeNull();
  const realGemini = t.engine.liveVoice.gemini;
  expect(realGemini).toBeTruthy();
  if (realGemini) {
    realGemini.open = (_url, _key, on) => {
      geminiHandlers = on;
      queueMicrotask(() => on.open?.());
      return {
        send(data: string) {
          const msg = JSON.parse(data) as Record<string, unknown>;
          geminiReceived.push(msg);
          if (msg.setup) {
            queueMicrotask(() => on.message(JSON.stringify({ setupComplete: {} })));
          }
        },
        close() {
          on.close();
        },
      };
    };
  }

  // Boot a real HTTP + WebSocket listener on an ephemeral loopback port (exact Mac/Windows/self-host shape).
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, srv) => t.realtime.fetch(req, srv as never, (r) => t.app.fetch(r)),
    websocket: t.realtime.websocket,
  });

  try {
    const sessRes = await api("/live-voice/sessions", {
      headers: { "X-Agentes-Client": "mobile" },
      json: {
        kind: "agent",
        transports: ["relay", "webrtc"],
        agentId,
        channelId,
        language: "pt-BR",
      },
    });
    expect(sessRes.status).toBe(200);
    const session = (await sessRes.json()) as {
      transport: "relay";
      id: string;
      ticket: string;
      path: string;
      engine: "gemini";
      sampleRate: number;
      inputSampleRate: number;
    };
    expect(session.transport).toBe("relay");
    expect(session.engine).toBe("gemini");
    expect(session.sampleRate).toBe(24_000);
    expect(session.inputSampleRate).toBe(16_000);

    const ws = new WebSocket(
      `ws://127.0.0.1:${listener.port}${session.path}?ticket=${encodeURIComponent(session.ticket)}&early=1`,
    );
    ws.binaryType = "arraybuffer";
    const receivedAudio: Uint8Array[] = [];
    const clientEvents: { type: string; delta?: string }[] = [];
    let resolveStarted!: () => void;
    const startedP = new Promise<void>((r) => {
      resolveStarted = r;
    });
    let resolveTranscript!: () => void;
    const transcriptP = new Promise<void>((r) => {
      resolveTranscript = r;
    });
    let resolveClosed!: () => void;
    const closedP = new Promise<void>((r) => {
      resolveClosed = r;
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") {
        const parsed = JSON.parse(ev.data) as { type: string; delta?: string };
        clientEvents.push(parsed);
        if (parsed.type === "session.started") resolveStarted();
        if (parsed.type === "session.output_transcript.delta") resolveTranscript();
        if (parsed.type === "session.closed") resolveClosed();
      } else {
        receivedAudio.push(new Uint8Array(ev.data as ArrayBuffer));
      }
    });

    // Wait for real WebSocket session.started round-trip from Gemini setupComplete.
    await startedP;
    expect(geminiReceived.some((m) => "setup" in m)).toBe(true);

    // Send real 16 kHz PCM16 binary audio from mobile -> server relay -> Gemini Live.
    const micPcm = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    ws.send(micPcm);
    await new Promise((r) => setTimeout(r, 30));
    const audioMsg = geminiReceived.find((m) => "realtimeInput" in m) as
      | { realtimeInput?: { audio?: { mimeType?: string; data?: string } } }
      | undefined;
    expect(audioMsg?.realtimeInput?.audio?.mimeType).toBe("audio/pcm;rate=16000");
    expect(audioMsg?.realtimeInput?.audio?.data).toBe(Buffer.from(micPcm).toString("base64"));

    // Send real 24 kHz PCM16 audio + transcript from Gemini -> server relay -> mobile WebSocket.
    const voicePcm = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const upstream = geminiHandlers as UpstreamOn | null;
    upstream?.message(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              { inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from(voicePcm).toString("base64") } },
            ],
          },
          outputTranscription: { text: "Oi! Tudo certo por aqui." },
        },
      }),
    );
    await transcriptP;
    expect(receivedAudio.length).toBeGreaterThanOrEqual(1);
    expect(Buffer.from(receivedAudio[0] ?? []).equals(Buffer.from(voicePcm))).toBe(true);
    expect(
      clientEvents.some((e) => e.type === "session.output_transcript.delta" && e.delta === "Oi! Tudo certo por aqui."),
    ).toBe(true);

    // Graceful close over the real WebSocket settles the session cleanly.
    ws.send(JSON.stringify({ type: "session.close" }));
    await closedP;
    ws.close();
    await api(`/live-voice/sessions/${session.id}/end`, { json: {} });
  } finally {
    listener.stop(true);
  }
});
