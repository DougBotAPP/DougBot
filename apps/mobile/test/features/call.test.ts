import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Agent, HouseLiveSession, LiveSession, LiveSessionStart, LiveVoiceRoom } from "@dougbot/client";
import {
  negotiatePhoneVoiceLeg,
  PhoneRelayLeg,
  RELAY_TICKET_KEPT_MS,
  relaySocketUrl,
  type VoiceLegBase,
  type VoiceRelayNative,
  type VoiceRelayOpenOptions,
} from "../../src/features/call/leg-relay";
import {
  type CallAudioDriver,
  callBarRoom,
  callBarShown,
  callLevel,
  callPress,
  createCallAudio,
  elapsedText,
  inviteableCallAgents,
  levelsFromStats,
  phoneHostsOthers,
  tilesOf,
  withLine,
} from "../../src/features/call/logic";
import { conversationControls } from "../../src/features/chat/logic";

/** Voice calls in the phone app (docs/adr/doug-0006-live-voice.md, the phone app): the rules apart from WebRTC. */

const room = (over: Partial<LiveVoiceRoom> = {}): LiveVoiceRoom => ({
  id: "r",
  channelId: "c",
  hostUserId: "me",
  agentIds: ["a1"],
  topic: null,
  people: [{ userId: "me", joinedAt: "", phone: true }],
  status: "live",
  startedAt: new Date(0).toISOString(),
  endedAt: null,
  lines: [],
  reportMessageId: null,
  ...over,
});

describe("a call on the phone", () => {
  test("how loud each one is, from WebRTC's stats", () => {
    const levels = levelsFromStats(
      [
        { type: "media-source", kind: "audio", audioLevel: 0.25 },
        { type: "inbound-rtp", kind: "audio", audioLevel: 0.04, trackIdentifier: "t-agent" },
        { type: "inbound-rtp", kind: "audio", audioLevel: 0.5, trackIdentifier: "t-unknown" },
        { type: "inbound-rtp", kind: "video", audioLevel: 1, trackIdentifier: "t-agent" },
      ],
      (id) => (id === "t-agent" ? "agent:a1" : null),
      "person:me",
    );
    expect(levels.get("person:me")).toBeCloseTo(0.7);
    expect(levels.get("agent:a1")).toBeCloseTo(0.28);
    expect(levels.size).toBe(2);
  });

  test("the phone says it alone hears the agents only while it runs them with others on", () => {
    expect(phoneHostsOthers(room(), "me")).toBe(false);
    const withBia = room({
      people: [
        { userId: "me", joinedAt: "", phone: true },
        { userId: "bia", joinedAt: "", phone: true },
      ],
    });
    expect(phoneHostsOthers(withBia, "me")).toBe(true);
    expect(phoneHostsOthers({ ...withBia, hostUserId: "bia" }, "me")).toBe(false);
    expect(phoneHostsOthers({ ...withBia, agentIds: [] }, "me")).toBe(false);
  });

  test("tiles: this person first, then the others, then the agents", () => {
    const r = room({
      people: [
        { userId: "bia", joinedAt: "" },
        { userId: "me", joinedAt: "", phone: true },
      ],
      agentIds: ["a1", "a2"],
    });
    expect(tilesOf(r, "me")).toEqual(["person:me", "person:bia", "agent:a1", "agent:a2"]);
    expect(tilesOf(null, "me")).toEqual(["person:me"]);
  });

  test("what was said, a line per turn, the last ones", () => {
    let lines = withLine([], "agent", " Olá");
    lines = withLine(lines, "agent", ", tudo bem?");
    lines = withLine(lines, "me", "Tudo");
    expect(lines).toEqual([
      { n: 1, who: "agent", text: "Olá, tudo bem?" },
      { n: 2, who: "me", text: "Tudo" },
    ]);
    for (let i = 0; i < 20; i++) lines = withLine(lines, i % 2 ? "me" : "agent", `${i}`);
    expect(lines.length).toBe(6);
    expect(new Set(lines.map((l) => l.n)).size).toBe(6);
    expect(withLine(lines, "agent", " ")).toEqual(lines);
  });

  test("with an agent, the conversation it is had in has its own bar", () => {
    expect(callBarShown(true, "live", "/chat/c1", "c1")).toBe(false);
    expect(callBarShown(true, "live", "/chat/c2", "c1")).toBe(true);
    expect(callBarShown(true, "live", "/chat/c1")).toBe(true);
  });

  test("how long the call has been on", () => {
    expect(elapsedText(0, 187_000)).toBe("3:07");
    expect(elapsedText(0, 3_765_000)).toBe("1:02:45");
    expect(elapsedText(10, 0)).toBe("0:00");
  });
});

describe("the conversation's call button", () => {
  const base = { inThisCall: false, live: false, dmAgent: false, keyOk: true as boolean | null };
  test("never hides: with no voice key an agent's DM says what is missing", () => {
    expect(callPress({ ...base, dmAgent: true, keyOk: false })).toBe("needs-key");
    expect(callPress({ ...base, dmAgent: true, keyOk: true })).toBe("call-agent");
    // While the key is asked, the call itself says if it fails.
    expect(callPress({ ...base, dmAgent: true, keyOk: null })).toBe("call-agent");
  });
  test("a group opens Chamada de voz, key or not (people call with no key)", () => {
    expect(callPress({ ...base, keyOk: false })).toBe("start");
  });
  test("the call this phone is on opens, a live one here joins", () => {
    expect(callPress({ ...base, inThisCall: true, live: true })).toBe("open");
    expect(callPress({ ...base, live: true, dmAgent: true, keyOk: false })).toBe("join");
  });
});

describe("phone audio routing (earpiece, speaker, headset-safe default)", () => {
  test("earpiece uses default route (null, flag 0) so headsets keep audio; speaker forces loudspeaker and stops proximity", () => {
    const log: string[] = [];
    const driver: CallAudioDriver = {
      start: (s) => log.push(`start:${s?.media}`),
      stop: () => log.push("stop"),
      setKeepScreenOn: (on) => log.push(`keepScreen:${on}`),
      setForceSpeakerphoneOn: (flag) => log.push(`forceSpeaker:${String(flag)}`),
      startProximitySensor: () => log.push("prox:on"),
      stopProximitySensor: () => log.push("prox:off"),
    };
    const audio = createCallAudio(driver);
    // Changing route before start does nothing.
    audio.setRoute("speaker");
    expect(log).toEqual([]);

    audio.start("earpiece");
    expect(log).toEqual(["start:audio", "keepScreen:true", "forceSpeaker:null", "prox:on"]);

    log.length = 0;
    audio.setRoute("speaker");
    expect(log).toEqual(["forceSpeaker:true", "prox:off"]);

    log.length = 0;
    audio.setRoute("earpiece");
    expect(log).toEqual(["forceSpeaker:null", "prox:on"]);

    log.length = 0;
    audio.stop();
    expect(log).toEqual(["prox:off", "keepScreen:false", "stop"]);
    expect(audio.isOn()).toBe(false);
  });
});

describe("call bar while navigating and inviting agents mid-call", () => {
  test("call bar shows outside /call while active, reserves space, and hides on /call or after end", () => {
    expect(callBarShown(true, "live", "/")).toBe(true);
    expect(callBarShown(true, "live", "/call")).toBe(false);
    expect(callBarShown(true, "ended", "/")).toBe(false);
    expect(callBarShown(false, "live", "/")).toBe(false);
    expect(callBarRoom(true, 44)).toBeGreaterThan(44);
    expect(callBarRoom(false, 44)).toBe(0);
    expect(callLevel({ levels: { "person:me": 0.2, "person:bia": 0.8 } })).toBe(0.8);
  });

  test("inviteableCallAgents respects talk_to_agents, canTalk, excludes unlisted & in-call, puts the Doug first", () => {
    const make = (over: Partial<Agent>): Agent =>
      ({
        id: "a",
        handle: "a",
        name: "A",
        role: "",
        instructions: "",
        model: "m",
        ownerUserId: null,
        hasCredential: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        canTalk: true,
        listed: true,
        builtin: null,
        ...over,
      }) as Agent;
    const ana = make({ id: "ana", name: "Ana", canTalk: true });
    const doug = make({ id: "doug", name: "Doug", builtin: "right_hand", canTalk: true });
    const priv = make({ id: "priv", name: "Priv", canTalk: false });
    const hidden = make({ id: "hidden", name: "Hidden", listed: false });
    const all = [ana, priv, hidden, doug];
    const allowedOrg = { permissions: ["post", "talk_to_agents"] as const };
    const noTalkOrg = { permissions: ["post"] as const };

    expect(inviteableCallAgents(all, allowedOrg, []).map((a) => a.id)).toEqual(["doug", "ana"]);
    expect(inviteableCallAgents(all, allowedOrg, ["doug"]).map((a) => a.id)).toEqual(["ana"]);
    expect(inviteableCallAgents(all, noTalkOrg, [])).toEqual([]);
  });
});

describe("conversation controls: person-to-person calls stay, agent-only actions stay with agents", () => {
  test("person DM keeps regular audio call, hides sessions, AI live voice, Doug phone calls and agent actions", () => {
    expect(
      conversationControls({
        isThread: false,
        dmType: "person",
        dmAgentTalkable: false,
        channelMember: false,
        channelAgentCount: 0,
        hasRightHand: true,
      }),
    ).toEqual({
      hasAgents: false,
      callable: true,
      liveVoice: false,
      phoneCall: false,
      sessions: false,
      agentActions: false,
    });
  });

  test("channel without agents keeps regular audio call, hides sessions, AI live voice, phone calls and agent actions", () => {
    expect(
      conversationControls({
        isThread: false,
        dmType: null,
        dmAgentTalkable: false,
        channelMember: true,
        channelAgentCount: 0,
        hasRightHand: true,
      }),
    ).toEqual({
      hasAgents: false,
      callable: true,
      liveVoice: false,
      phoneCall: false,
      sessions: false,
      agentActions: false,
    });
  });

  test("reachable agent DM enables sessions, AI live voice, Doug phone calls and agent actions", () => {
    expect(
      conversationControls({
        isThread: false,
        dmType: "agent",
        dmAgentTalkable: true,
        channelMember: false,
        channelAgentCount: 0,
        hasRightHand: true,
      }),
    ).toEqual({
      hasAgents: true,
      callable: true,
      liveVoice: true,
      phoneCall: true,
      sessions: true,
      agentActions: true,
    });
  });

  test("locked agent DM hides call, sessions, phone calls and agent actions", () => {
    expect(
      conversationControls({
        isThread: false,
        dmType: "agent",
        dmAgentTalkable: false,
        channelMember: false,
        channelAgentCount: 0,
        hasRightHand: true,
      }),
    ).toEqual({
      hasAgents: true,
      callable: false,
      liveVoice: false,
      phoneCall: false,
      sessions: false,
      agentActions: false,
    });
  });

  test("channel with agents enables live voice, sessions and agent actions; phone calls require Doug", () => {
    expect(
      conversationControls({
        isThread: false,
        dmType: null,
        dmAgentTalkable: false,
        channelMember: true,
        channelAgentCount: 2,
        hasRightHand: false,
      }),
    ).toEqual({
      hasAgents: true,
      callable: true,
      liveVoice: true,
      phoneCall: false,
      sessions: true,
      agentActions: true,
    });
  });

  test("threads hide calls and sessions and keep agent actions only when agents are present", () => {
    expect(
      conversationControls({
        isThread: true,
        dmType: "person",
        dmAgentTalkable: false,
        channelMember: false,
        channelAgentCount: 0,
        hasRightHand: true,
      }),
    ).toEqual({
      hasAgents: false,
      callable: false,
      liveVoice: false,
      phoneCall: false,
      sessions: false,
      agentActions: false,
    });
    expect(
      conversationControls({
        isThread: true,
        dmType: null,
        dmAgentTalkable: false,
        channelMember: true,
        channelAgentCount: 1,
        hasRightHand: true,
      }),
    ).toEqual({
      hasAgents: true,
      callable: false,
      liveVoice: false,
      phoneCall: false,
      sessions: false,
      agentActions: true,
    });
  });

  test("ChatScreen and AllSheet gate sessions, phone calls and agent-only controls via conversationControls", () => {
    const chatSrc = readFileSync(resolve(import.meta.dir, "../../src/features/chat/ChatScreen.tsx"), "utf8");
    expect(chatSrc).toContain("conversationControls({");
    expect(chatSrc).toContain("controls.sessions");
    expect(chatSrc).toContain("controls.liveVoice");
    expect(chatSrc).toContain("controls.phoneCall");
    expect(chatSrc).toContain("controls.agentActions");
    expect(chatSrc).toContain('icon: "handset" as const');

    const allSrc = readFileSync(resolve(import.meta.dir, "../../src/features/chats/AllSheet.tsx"), "utf8");
    expect(allSrc).toContain("conversation.agents !== false");
  });

  test("AgentCallView keeps danger tone unshadowed by an explicit undefined color when failed", () => {
    const viewSrc = readFileSync(resolve(import.meta.dir, "../../src/features/call/AgentCallView.tsx"), "utf8");
    expect(viewSrc).toContain("failed ? undefined : { color:");
    expect(viewSrc).not.toContain("{ color: failed ? undefined");
  });
});

function createFakeVoiceRelay() {
  const opened: VoiceRelayOpenOptions[] = [];
  const sent: { id: string; text: string }[] = [];
  const micMuted: { id: string; muted: boolean }[] = [];
  const outputMuted: { id: string; muted: boolean }[] = [];
  const routes: string[] = [];
  const hushed: string[] = [];
  const closed: string[] = [];
  const listeners = {
    onEvent: new Set<(e: { id: string; data: string }) => void>(),
    onLevel: new Set<(e: { id: string; level: number }) => void>(),
    onClosed: new Set<(e: { id: string; reason: string }) => void>(),
  };
  const native: VoiceRelayNative = {
    open: async (opts) => {
      opened.push(opts);
    },
    send: (id, text) => {
      sent.push({ id, text });
    },
    setMicMuted: (id, muted) => {
      micMuted.push({ id, muted });
    },
    setOutputMuted: (id, muted) => {
      outputMuted.push({ id, muted });
    },
    setRoute: (route) => {
      routes.push(route);
    },
    hush: (id) => {
      hushed.push(id);
    },
    close: async (id) => {
      closed.push(id);
    },
    addListener(eventName, listener) {
      const set = listeners[eventName] as Set<typeof listener>;
      set.add(listener);
      return { remove: () => void set.delete(listener) };
    },
  };
  const emitEvent = (id: string, event: Record<string, unknown>) => {
    const data = JSON.stringify(event);
    for (const fn of listeners.onEvent) fn({ id, data });
  };
  const emitLevel = (id: string, level: number) => {
    for (const fn of listeners.onLevel) fn({ id, level });
  };
  const emitClosed = (id: string, reason: string) => {
    for (const fn of listeners.onClosed) fn({ id, reason });
  };
  return {
    native,
    opened,
    sent,
    micMuted,
    outputMuted,
    routes,
    hushed,
    closed,
    emitEvent,
    emitLevel,
    emitClosed,
    listenerCounts: () => ({
      event: listeners.onEvent.size,
      level: listeners.onLevel.size,
      closed: listeners.onClosed.size,
    }),
  };
}

describe("live voice relay transport on the phone (Gemini Live, house voice & GPT-Live)", () => {
  test("relaySocketUrl converts HTTP/HTTPS self-host and local server URLs to WS/WSS with encoded ticket", () => {
    expect(relaySocketUrl("https://self.example/", "/api/live-voice/relay", "tk+1/2=3")).toBe(
      "wss://self.example/api/live-voice/relay?ticket=tk%2B1%2F2%3D3&early=1",
    );
    expect(relaySocketUrl("http://127.0.0.1:4310", "api/live-voice/relay", "abc")).toBe(
      "ws://127.0.0.1:4310/api/live-voice/relay?ticket=abc&early=1",
    );
  });

  test("negotiatePhoneVoiceLeg opens PhoneRelayLeg for Gemini Live (16 kHz in / 24 kHz out) without touching WebRTC", async () => {
    const fake = createFakeVoiceRelay();
    let webrtcCalled = false;
    const askedTransports: (string[] | null | undefined)[] = [];
    const events: string[] = [];
    const levels: number[] = [];
    const delegations: string[] = [];
    let closedReason: string | null = null;

    const geminiSession: HouseLiveSession = {
      transport: "relay",
      id: "sess-gemini-1",
      ticket: "ticket-gemini",
      path: "/api/live-voice/relay",
      engine: "gemini",
      sampleRate: 24_000,
      inputSampleRate: 16_000,
      voice: "Puck",
      maxSeconds: 1800,
      minSeconds: 0,
    };

    const leg = await negotiatePhoneVoiceLeg({
      native: fake.native,
      serverUrl: "https://selfhost.example",
      cookie: "better-auth.session_token=abc",
      route: "earpiece",
      checkPermission: async () => true,
      start: async (extra) => {
        askedTransports.push(extra.transports);
        return geminiSession;
      },
      openWebRtc: async () => {
        webrtcCalled = true;
        throw new Error("should not open WebRTC");
      },
      handlers: {
        event: (e) => events.push(e.type),
        level: (v) => levels.push(v),
        delegation: (id) => delegations.push(id),
        closed: (r) => {
          closedReason = r;
        },
      },
    });

    expect(webrtcCalled).toBe(false);
    expect(leg).toBeInstanceOf(PhoneRelayLeg);
    expect(askedTransports).toEqual([["relay", "webrtc"]]);
    expect(fake.opened).toEqual([
      {
        id: "sess-gemini-1",
        url: "wss://selfhost.example/api/live-voice/relay?ticket=ticket-gemini&early=1",
        sampleRate: 24_000,
        inputSampleRate: 16_000,
        cookie: "better-auth.session_token=abc",
        route: "earpiece",
        micMuted: true,
        outputMuted: false,
      },
    ]);

    // Commands queued before session.started flush once started, and mic unmutes then.
    leg.instruct("Fale curto.");
    expect(fake.sent).toEqual([]);
    fake.emitEvent("sess-gemini-1", { type: "session.started" });
    expect(fake.micMuted.at(-1)).toEqual({ id: "sess-gemini-1", muted: false });
    expect(fake.sent.map((s) => JSON.parse(s.text).type)).toEqual(["session.instructions.append"]);

    // Barge-in flushes playback; delegation forwards to host; level updates.
    fake.emitEvent("sess-gemini-1", { type: "session.speech.started" });
    expect(fake.hushed).toEqual(["sess-gemini-1"]);
    fake.emitEvent("sess-gemini-1", { type: "session.delegation.created", delegation: { id: "del-1" } });
    expect(delegations).toEqual(["del-1"]);
    fake.emitLevel("sess-gemini-1", 0.72);
    expect(levels).toEqual([0.72]);
    expect(leg.level).toBe(0.72);

    // Controls: mute, hear, output mute, route, hush.
    leg.setMic(false);
    expect(fake.micMuted.at(-1)).toEqual({ id: "sess-gemini-1", muted: true });
    leg.setMic(true);
    leg.hear(false);
    expect(fake.micMuted.at(-1)).toEqual({ id: "sess-gemini-1", muted: true });
    expect(JSON.parse(fake.sent.at(-1)?.text ?? "{}")).toEqual({ type: "session.input_audio.mute" });
    leg.setOutputMuted(true);
    expect(fake.outputMuted).toEqual([{ id: "sess-gemini-1", muted: true }]);
    leg.setRoute("speaker");
    expect(fake.routes).toEqual(["speaker"]);
    leg.hush();
    expect(fake.hushed).toEqual(["sess-gemini-1", "sess-gemini-1"]);

    // Graceful close sends session.close, settles on session.closed, detaches listeners, and calls endSession.
    const ended: string[] = [];
    const closing = leg.close(async (id) => {
      ended.push(id);
    });
    expect(JSON.parse(fake.sent.at(-1)?.text ?? "{}")).toEqual({ type: "session.close" });
    fake.emitEvent("sess-gemini-1", { type: "session.closed", reason: "ended" });
    await closing;
    expect(closedReason).toBe("ended");
    expect(fake.closed).toEqual(["sess-gemini-1"]);
    expect(ended).toEqual(["sess-gemini-1"]);
    expect(fake.listenerCounts()).toEqual({ event: 0, level: 0, closed: 0 });
    expect(events).toContain("session.started");
  });

  test("negotiatePhoneVoiceLeg opens WebRTC when server answers offer (GPT-Live) or native relay is absent", async () => {
    const fake = createFakeVoiceRelay();
    const calls: unknown[] = [];
    const fakeRtcLeg: VoiceLegBase = {
      session: {
        transport: "webrtc",
        id: "sess-gpt-1",
        sdp: "v=0\r\nanswer",
        voice: "marin",
        maxSeconds: 1800,
        minSeconds: 60,
      } satisfies LiveSession,
      level: 0,
      hear() {},
      instruct() {},
      note() {},
      answer() {},
      setMic() {},
      setOutputMuted() {},
      setRoute() {},
      hush() {},
      async close() {},
    };

    const leg = await negotiatePhoneVoiceLeg({
      native: fake.native,
      serverUrl: "https://selfhost.example",
      route: "earpiece",
      checkPermission: async () => true,
      start: async (extra): Promise<LiveSessionStart> => {
        calls.push(extra);
        if (!extra.sdp) return { transport: "offer" };
        return fakeRtcLeg.session as LiveSession;
      },
      openWebRtc: async (startOffer) => {
        const res = await startOffer("v=0\r\noffer");
        expect(res.sdp).toBe("v=0\r\nanswer");
        return fakeRtcLeg;
      },
      handlers: {},
    });

    expect(leg).toBe(fakeRtcLeg);
    expect(fake.opened).toEqual([]);
    expect(calls).toEqual([{ transports: ["relay", "webrtc"] }, { sdp: "v=0\r\noffer", transports: ["webrtc"] }]);

    // Older binary with native=null skips relay negotiation and opens WebRTC directly.
    calls.length = 0;
    const legacyLeg = await negotiatePhoneVoiceLeg({
      native: null,
      serverUrl: "https://selfhost.example",
      route: "earpiece",
      checkPermission: async () => true,
      start: async (extra): Promise<LiveSessionStart> => {
        calls.push(extra);
        return fakeRtcLeg.session as LiveSession;
      },
      openWebRtc: async (startOffer) => {
        await startOffer("v=0\r\nlegacy");
        return fakeRtcLeg;
      },
      handlers: {},
    });
    expect(legacyLeg).toBe(fakeRtcLeg);
    expect(calls).toEqual([{ sdp: "v=0\r\nlegacy", transports: ["webrtc"] }]);
  });

  test("negotiatePhoneVoiceLeg refreshes an expired relay ticket after a slow mic permission prompt", async () => {
    const fake = createFakeVoiceRelay();
    let clock = 1_000;
    let count = 0;
    await negotiatePhoneVoiceLeg({
      native: fake.native,
      serverUrl: "https://selfhost.example",
      route: "earpiece",
      now: () => clock,
      checkPermission: async () => {
        clock += RELAY_TICKET_KEPT_MS + 5_000;
        return true;
      },
      start: async () => ({
        transport: "relay",
        id: `sess-${++count}`,
        ticket: `ticket-${count}`,
        path: "/api/live-voice/relay",
        engine: "house",
        sampleRate: 24_000,
        voice: "Chelsie",
        maxSeconds: 1800,
        minSeconds: 0,
      }),
      openWebRtc: async () => {
        throw new Error("should not open WebRTC");
      },
      handlers: {},
    });
    expect(count).toBe(2);
    expect(fake.opened[0]?.url).toContain("ticket=ticket-2");
    expect(fake.opened[0]?.inputSampleRate).toBe(24_000);
  });

  test("PhoneRelayLeg handles warmed Qwen session.started during open and rejects cleanly on early session.closed", async () => {
    // Warmed Qwen (`warmModel` + `early=1`): session.started arrives while native.open() is resolving.
    const fakeWarm = createFakeVoiceRelay();
    const baseOpen = fakeWarm.native.open;
    fakeWarm.native.open = async (opts) => {
      await baseOpen(opts);
      fakeWarm.emitEvent(opts.id, { type: "session.started" });
      fakeWarm.emitEvent(opts.id, { type: "session.output_transcript.delta", delta: "Olá do Qwen!" });
    };
    const seen: string[] = [];
    const warmLeg = await PhoneRelayLeg.open(
      {
        transport: "relay",
        id: "sess-qwen-warm",
        ticket: "tk-warm",
        path: "/api/live-voice/relay",
        engine: "house",
        sampleRate: 24_000,
        voice: "longanqian_v3.1",
        maxSeconds: 1800,
        minSeconds: 0,
      },
      { native: fakeWarm.native, serverUrl: "https://dougbot.app", route: "earpiece" },
      { event: (e) => seen.push(e.type) },
    );
    expect(seen).toEqual(["session.started", "session.output_transcript.delta"]);
    expect(fakeWarm.micMuted.at(-1)).toEqual({ id: "sess-qwen-warm", muted: false });
    // Subsequent instruction sends immediately because `started` is already true.
    warmLeg.instruct("Seja breve.");
    expect(fakeWarm.sent.map((s) => JSON.parse(s.text).type)).toEqual(["session.instructions.append"]);
    await warmLeg.close(async () => {});

    // Early session.closed during open: rejects open() instead of resolving a dead leg or firing handlers.closed.
    const fakeDrop = createFakeVoiceRelay();
    const dropBaseOpen = fakeDrop.native.open;
    fakeDrop.native.open = async (opts) => {
      await dropBaseOpen(opts);
      fakeDrop.emitEvent(opts.id, { type: "session.closed", reason: "connection_lost" });
    };
    let closedCallbackFired = false;
    await expect(
      PhoneRelayLeg.open(
        {
          transport: "relay",
          id: "sess-qwen-drop",
          ticket: "tk-drop",
          path: "/api/live-voice/relay",
          engine: "house",
          sampleRate: 24_000,
          voice: "longanqian_v3.1",
          maxSeconds: 1800,
          minSeconds: 0,
        },
        { native: fakeDrop.native, serverUrl: "https://dougbot.app", route: "earpiece" },
        {
          closed: () => {
            closedCallbackFired = true;
          },
        },
      ),
    ).rejects.toThrow("connection_lost");
    expect(closedCallbackFired).toBe(false);
    expect(fakeDrop.closed).toEqual(["sess-qwen-drop"]);
    expect(fakeDrop.listenerCounts()).toEqual({ event: 0, level: 0, closed: 0 });
  });

  test("negotiatePhoneVoiceLeg falls back to WebRTC against older self-hosted servers that reject sdp-less probes", async () => {
    const fake = createFakeVoiceRelay();
    const fakeRtcLeg: VoiceLegBase = {
      session: {
        transport: "webrtc",
        id: "sess-old-server",
        sdp: "v=0\r\nanswer",
        voice: "marin",
        maxSeconds: 1800,
        minSeconds: 60,
      } satisfies LiveSession,
      level: 0,
      hear() {},
      instruct() {},
      note() {},
      answer() {},
      setMic() {},
      setOutputMuted() {},
      setRoute() {},
      hush() {},
      async close() {},
    };
    const leg = await negotiatePhoneVoiceLeg({
      native: fake.native,
      serverUrl: "https://old-selfhost.example",
      route: "earpiece",
      checkPermission: async () => true,
      start: async (extra) => {
        if (!extra.sdp) throw Object.assign(new Error("sdp: Required"), { status: 400, code: "invalid_request" });
        return fakeRtcLeg.session as LiveSession;
      },
      openWebRtc: async (startOffer) => {
        const res = await startOffer("v=0\r\noffer");
        expect(res.sdp).toBe("v=0\r\nanswer");
        return fakeRtcLeg;
      },
      handlers: {},
    });
    expect(leg).toBe(fakeRtcLeg);
    expect(fake.opened).toEqual([]);
  });
});
