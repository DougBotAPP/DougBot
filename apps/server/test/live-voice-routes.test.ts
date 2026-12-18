import { afterEach, expect, test } from "bun:test";
import { createFakeZimMedia } from "@dougbot/adapters";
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

test("E2E Q&A: mobile client talks binary 24 kHz PCM16 over real WebSocket to Qwen (house voice) with warmModel, barge-in and delegation", async () => {
  t = await createTestServer({ env: { WALLET_RELAY_URL: "off" } });
  const ana = browser(t);
  await signUp(ana, "ana@qa-qwen.test");
  const { orgId, agentId } = await seedOrg(ana);
  const api = (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);

  // Wire direct Qwen / Empirio Labs house voice + fake wallet on the real server (exact Cloud / own-Empirio shape,
  // including `warmModel` warming the Qwen socket during POST /live-voice/sessions before the phone attaches).
  const qwenReceived: Record<string, unknown>[] = [];
  type UpstreamOn = { open?(): void; message(data: string): void; close(): void };
  let qwenHandlers: UpstreamOn | null = null;
  const greetingPcm = new Uint8Array([9, 8, 7, 6, 5, 4]);
  const media = createFakeZimMedia({ credits: 500 });

  t.engine.liveVoice.house = {
    apiKey: "empirio-qa-key",
    media,
    charges: null,
    open: (_url, _key, on) => {
      qwenHandlers = on;
      queueMicrotask(() => {
        on.open?.();
        on.message(JSON.stringify({ type: "session.created", session: { id: "qwen-sess-1" } }));
      });
      return {
        send(data: string) {
          const msg = JSON.parse(data) as Record<string, unknown>;
          qwenReceived.push(msg);
          if (msg.type === "session.update") {
            queueMicrotask(() => {
              on.message(JSON.stringify({ type: "session.updated" }));
              // Warmed Qwen starts greeting before the mobile socket attaches (`early=1` flushes it on attach).
              on.message(
                JSON.stringify({
                  type: "response.output_audio.delta",
                  delta: Buffer.from(greetingPcm).toString("base64"),
                }),
              );
              on.message(JSON.stringify({ type: "response.output_audio_transcript.delta", delta: "Olá do Qwen!" }));
            });
          }
        },
        close() {
          on.close();
        },
      };
    },
  };

  // Default engine with house voice and no OpenAI key is `house` (Qwen).
  const viewRes = await api("/live-voice");
  expect(viewRes.status).toBe(200);
  const view = (await viewRes.json()) as { state: string; engine: string; house: { perMinute: number } | null };
  expect(view.state).toBe("ok");
  expect(view.engine).toBe("house");
  expect(view.house?.perMinute).toBeGreaterThan(0);

  const { channelId } = (await (await api("/dms", { json: { agentId } })).json()) as { channelId: string };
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
      engine: "house";
      sampleRate: number;
      inputSampleRate?: number;
    };
    expect(session.transport).toBe("relay");
    expect(session.engine).toBe("house");
    expect(session.sampleRate).toBe(24_000);
    expect(session.inputSampleRate).toBeUndefined();

    // Give warmModel a tick so Qwen's session.updated + greeting audio are already buffered before the phone connects.
    await new Promise((r) => setTimeout(r, 25));

    const ws = new WebSocket(
      `ws://127.0.0.1:${listener.port}${session.path}?ticket=${encodeURIComponent(session.ticket)}&early=1`,
    );
    ws.binaryType = "arraybuffer";
    const receivedAudio: Uint8Array[] = [];
    const clientEvents: { type: string; delta?: string; delegation?: { id?: string; request?: string } }[] = [];
    let resolveGreeting!: () => void;
    const greetingP = new Promise<void>((r) => {
      resolveGreeting = r;
    });
    let resolveBargeIn!: () => void;
    const bargeInP = new Promise<void>((r) => {
      resolveBargeIn = r;
    });
    let resolveDelegation!: () => void;
    const delegationP = new Promise<void>((r) => {
      resolveDelegation = r;
    });
    let resolveClosed!: () => void;
    const closedP = new Promise<void>((r) => {
      resolveClosed = r;
    });

    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") {
        const parsed = JSON.parse(ev.data) as {
          type: string;
          delta?: string;
          delegation?: { id?: string; request?: string };
        };
        clientEvents.push(parsed);
        if (parsed.type === "session.output_transcript.delta") resolveGreeting();
        if (parsed.type === "session.speech.started") resolveBargeIn();
        if (parsed.type === "session.delegation.created") resolveDelegation();
        if (parsed.type === "session.closed") resolveClosed();
      } else {
        receivedAudio.push(new Uint8Array(ev.data as ArrayBuffer));
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });

    // Warmed greeting audio + transcript + session.started flush immediately on attach.
    await greetingP;
    expect(clientEvents.some((e) => e.type === "session.started")).toBe(true);
    expect(clientEvents.some((e) => e.type === "session.output_transcript.delta" && e.delta === "Olá do Qwen!")).toBe(
      true,
    );
    expect(receivedAudio.length).toBeGreaterThanOrEqual(1);
    expect(Buffer.from(receivedAudio[0] ?? []).equals(Buffer.from(greetingPcm))).toBe(true);

    // Send 24 kHz PCM16 mic binary audio -> relay translates to OpenAI Realtime input_audio_buffer.append for Qwen.
    const micPcm = new Uint8Array([11, 22, 33, 44, 55, 66]);
    ws.send(micPcm);
    await new Promise((r) => setTimeout(r, 30));
    const audioAppend = qwenReceived.find((m) => m.type === "input_audio_buffer.append") as
      | { audio?: string }
      | undefined;
    expect(audioAppend?.audio).toBe(Buffer.from(micPcm).toString("base64"));

    // Barge-in & delegation events from Qwen translate to GPT-Live dialect for mobile PhoneRelayLeg.
    const upstream = qwenHandlers as UpstreamOn | null;
    upstream?.message(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
    await bargeInP;
    upstream?.message(
      JSON.stringify({
        type: "response.done",
        response: {
          output: [
            {
              type: "function_call",
              call_id: "call-qwen-1",
              name: "get_work_done",
              arguments: JSON.stringify({ request: "confere os pedidos" }),
            },
          ],
        },
      }),
    );
    await delegationP;
    expect(
      clientEvents.some(
        (e) =>
          e.type === "session.delegation.created" &&
          e.delegation?.id === "call-qwen-1" &&
          e.delegation?.request === "confere os pedidos",
      ),
    ).toBe(true);

    // Graceful close ends Qwen cleanly.
    ws.send(JSON.stringify({ type: "session.close" }));
    await closedP;
    ws.close();
    await api(`/live-voice/sessions/${session.id}/end`, { json: {} });
  } finally {
    listener.stop(true);
  }
});

test("E2E Q&A: mobile client negotiates GPT-Live (OpenAI WebRTC) via offer -> webrtc answer", async () => {
  t = await createTestServer({ env: { WALLET_RELAY_URL: "off" } });
  const ana = browser(t);
  await signUp(ana, "ana@qa-gptlive.test");
  const { orgId, agentId } = await seedOrg(ana);
  const api = (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);

  // Stub OpenAI key check + GPT-Live session creation on the real server.
  const openAiCalls: string[] = [];
  t.engine.liveVoice.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    openAiCalls.push(url);
    if (url.includes("/models/")) return Response.json({ id: "gpt-live-1" });
    if (url.includes("/live/sessions")) {
      return Response.json({
        session: { id: "oai-sess-1" },
        transport: { type: "webrtc", sdp: "v=0\r\nopenai-webrtc-answer" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const saveKey = await api("/live-voice", {
    method: "PUT",
    json: { apiKey: "sk-proj-qa-gpt-live-key-0123456789" },
  });
  expect(saveKey.status).toBe(200);
  const { channelId } = (await (await api("/dms", { json: { agentId } })).json()) as { channelId: string };

  // Step 1: mobile probes with transports: ["relay", "webrtc"] -> server asks for WebRTC offer.
  const probeRes = await api("/live-voice/sessions", {
    headers: { "X-Agentes-Client": "mobile" },
    json: { kind: "agent", transports: ["relay", "webrtc"], agentId, channelId, language: "pt-BR" },
  });
  expect(probeRes.status).toBe(200);
  expect(await probeRes.json()).toEqual({ transport: "offer" });

  // Step 2: mobile sends WebRTC SDP offer -> server returns OpenAI WebRTC answer.
  const openRes = await api("/live-voice/sessions", {
    headers: { "X-Agentes-Client": "mobile" },
    json: {
      kind: "agent",
      sdp: "v=0\r\nmobile-webrtc-offer",
      transports: ["webrtc"],
      agentId,
      channelId,
      language: "pt-BR",
    },
  });
  expect(openRes.status).toBe(200);
  const opened = (await openRes.json()) as { transport: string; id: string; sdp: string };
  expect(opened.transport).toBe("webrtc");
  expect(opened.sdp).toBe("v=0\r\nopenai-webrtc-answer");
  expect(openAiCalls.some((u) => u.includes("/live/sessions"))).toBe(true);

  const endRes = await api(`/live-voice/sessions/${opened.id}/end`, { json: {} });
  expect(endRes.status).toBe(204);
});
