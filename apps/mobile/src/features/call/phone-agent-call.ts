import type { ApiClient, LiveCallStageWork, RealtimeConnection } from "@dougbot/client";
import { type MediaStream, mediaDevices } from "react-native-webrtc";
import { callActive } from "./active";
import { PhoneLeg } from "./leg";
import { type CallLine, withLine } from "./logic";
import { type CallRoute, setCallRoute, startCallAudio, stopCallAudio } from "./route";

/**
 * A call with one agent from its DM, on the phone (ADR doug-0006, as the web's `AgentCall`): the microphone and the
 * agent's voice go between the phone and OpenAI; the server hands what is asked to the agent in its conversation and
 * gives its answer back to the voice. This side carries the audio, the captions and where the sound goes.
 */

export interface PhoneAgentCallState {
  phase: "connecting" | "live" | "ended" | "failed";
  error: unknown;
  micOn: boolean;
  route: CallRoute;
  caption: { who: "agent" | "me"; text: string } | null;
  /** What was said, a line per turn, the last ones (`withLine`). */
  lines: CallLine[];
  /** How loud the agent is now, 0 to 1. */
  level: number;
  startedAt: number;
  /** The server's voice session id (available as soon as the session opens). */
  sessionId: string | null;
  /** Whether the agent's computer screen is currently shared on the call stage. */
  screenOn: boolean;
  /** Live file currently shown on the call stage. */
  stageWork: LiveCallStageWork | null;
  /** It handed work to the agent and the answer has not been told yet. */
  working: boolean;
  /** Why it ended on its own ("connection_lost", what OpenAI said); null while on, or ended by the person. */
  closedBy: string | null;
}

/** Words it says right after handing work over ("deixa eu ver") are not the answer yet. */
const FILLER_MS = 5000;
const CAPTION_IDLE_MS = 4200;
const LEVEL_MS = 250;
const HUSH_MS = 1200;

/** Minimal AppState contract so native calls pause WebRTC `getStats()` while backgrounded without breaking pure tests. */
export interface CallAppStateLike {
  currentState?: string | null;
  addEventListener?: (type: "change", listener: (state: string) => void) => { remove(): void };
}

function defaultAppState(): CallAppStateLike | null {
  try {
    // Dynamic require keeps unit tests without a react-native mock (e.g. `call-audio-owner.test.ts`) loadable in Bun.
    const rn = require("react-native") as { AppState?: CallAppStateLike };
    return rn?.AppState ?? null;
  } catch {
    return null;
  }
}

export class PhoneAgentCall {
  private state: PhoneAgentCallState = {
    phase: "connecting",
    error: null,
    micOn: true,
    route: "earpiece",
    caption: null,
    lines: [],
    level: 0,
    startedAt: Date.now(),
    sessionId: null,
    screenOn: false,
    stageWork: null,
    working: false,
    closedBy: null,
  };
  private workingSince = 0;
  private listeners = new Set<() => void>();
  private mic: MediaStream | null = null;
  private leg: PhoneLeg | null = null;
  private done = false;
  /** This call holds the phone's call audio and its "a call is on": only the call that took them gives them back. */
  private holdsAudio = false;
  private captionIdle: ReturnType<typeof setTimeout> | null = null;
  private hushed: ReturnType<typeof setTimeout> | null = null;
  private levels: ReturnType<typeof setInterval> | null = null;
  private readingLevel = false;
  private foreground = true;
  private stopAppWatch: (() => void) | null = null;
  private offEvent: (() => void) | null = null;

  constructor(
    private readonly o: {
      api: ApiClient;
      orgId: string;
      agentId: string;
      channelId: string;
      language: string;
      rules?: string;
      connection?: RealtimeConnection | null;
      appState?: CallAppStateLike | null;
    },
  ) {}

  get agentId() {
    return this.o.agentId;
  }
  get channelId() {
    return this.o.channelId;
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getState = () => this.state;
  private set(patch: Partial<PhoneAgentCallState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private onEvent(e: { type: string; [key: string]: unknown }) {
    if (this.done) return;
    const sessionId = this.state.sessionId ?? this.leg?.session?.id ?? null;
    if (!sessionId || e.sessionId !== sessionId) return;
    if (e.type === "live.screen" && e.agentId === this.o.agentId) {
      this.set({ screenOn: Boolean(e.on) });
    }
    if (e.type === "live.stage") {
      const work = (e.work as LiveCallStageWork | null | undefined) ?? null;
      this.set({ stageWork: work });
    }
  }

  async start() {
    try {
      this.offEvent =
        this.o.connection?.onUserEvent((e) => this.onEvent(e as { type: string; [key: string]: unknown })) ?? null;
      const mic = (await mediaDevices.getUserMedia({ audio: true, video: false })) as MediaStream;
      // Stopped while the microphone was being opened: another call may hold the audio by now, and it stays its own.
      if (this.done) {
        for (const t of mic.getTracks()) t.stop();
        mic.release();
        return;
      }
      this.mic = mic;
      const track = mic.getAudioTracks()[0];
      if (!track) throw new Error("no microphone");
      // Muted before the microphone was there: it opens muted, as the screen says.
      track.enabled = this.state.micOn;
      callActive.set(true);
      this.holdsAudio = true;
      startCallAudio(this.state.route);
      this.leg = await PhoneLeg.open(
        track,
        async (sdp) => {
          const started = await this.o.api.liveVoice.startSession(this.o.orgId, {
            kind: "agent",
            sdp,
            agentId: this.o.agentId,
            channelId: this.o.channelId,
            language: this.o.language,
          });
          if (!this.done) this.set({ sessionId: started.id });
          return started;
        },
        {
          event: (e) => {
            if (e.type === "session.started") this.set({ phase: "live", startedAt: Date.now() });
            if (e.type === "session.output_transcript.delta" && e.delta) {
              this.stillTalking();
              if (this.state.working && Date.now() - this.workingSince > FILLER_MS) this.set({ working: false });
              this.caption("agent", e.delta);
            }
            if (e.type === "session.delegation.created") {
              this.workingSince = Date.now();
              this.set({ working: true });
            }
            if (e.type === "session.input_transcript.delta" && e.delta) this.caption("me", e.delta);
          },
          closed: (reason) => {
            if (!this.done) this.set({ closedBy: reason });
            void this.stop();
          },
          // The server takes what it delegates, on its sideband.
          delegation: () => {},
        },
      );
      if (this.o.rules) this.leg.instruct(this.o.rules);
      if (this.done) void this.leg.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
      else this.startLevelPolling();
    } catch (error) {
      this.set({ phase: "failed", error });
      this.cleanup();
    }
  }

  private caption(who: "agent" | "me", delta: string) {
    const was = this.state.caption;
    const text = was && was.who === who ? `${was.text}${delta}` : delta.trimStart();
    this.set({
      caption: { who, text: text.length > 220 ? `…${text.slice(-220)}` : text },
      lines: withLine(this.state.lines, who, delta),
    });
    if (this.captionIdle) clearTimeout(this.captionIdle);
    this.captionIdle = setTimeout(() => this.set({ caption: null }), CAPTION_IDLE_MS);
  }

  private startLevelPolling() {
    const appState = this.o.appState !== undefined ? this.o.appState : defaultAppState();
    this.foreground = !appState?.currentState || appState.currentState === "active";
    const sub = appState?.addEventListener?.("change", (next) => {
      const active = next === "active";
      if (active === this.foreground) return;
      this.foreground = active;
      this.syncLevelInterval();
    });
    this.stopAppWatch = sub ? () => sub.remove() : null;
    this.syncLevelInterval();
  }

  private syncLevelInterval() {
    if (this.done || !this.foreground) {
      if (this.levels) {
        clearInterval(this.levels);
        this.levels = null;
      }
      return;
    }
    if (!this.levels) this.levels = setInterval(() => void this.readLevel(), LEVEL_MS);
  }

  private async readLevel() {
    const pc = this.leg?.pc;
    if (!pc || this.done || !this.foreground || this.readingLevel) return;
    this.readingLevel = true;
    try {
      const stats = (await pc.getStats()) as Map<string, Record<string, unknown>>;
      if (this.done || !this.foreground) return;
      let level = 0;
      for (const r of stats.values())
        if (r.type === "inbound-rtp" && r.kind === "audio" && typeof r.audioLevel === "number")
          level = Math.max(level, Math.min(1, Math.sqrt(r.audioLevel) * 1.4));
      const v = level > this.state.level ? level : this.state.level * 0.6;
      if (Math.abs(v - this.state.level) > 0.04) this.set({ level: v });
    } catch {
    } finally {
      this.readingLevel = false;
    }
  }

  /** Something for the voice to know or say, outside what was asked. */
  tell(content: string) {
    this.leg?.instruct(content);
  }

  toggleMic() {
    this.setMic(!this.state.micOn);
  }

  setMic(on: boolean) {
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = on;
    this.set({ micOn: on });
  }

  /**
   * "Parar": the agent's voice goes silent here at once and it is told to stop. Its sound comes back once what it was
   * saying has ended (no words for `HUSH_MS`), so its next answer is heard.
   */
  hush() {
    const track = this.leg?.voiceTrack;
    if (!track) return;
    track.enabled = false;
    this.leg?.instruct("The person pressed stop. Stop talking now, say nothing about it, and listen.");
    this.stillTalking(true);
  }

  private stillTalking(start = false) {
    if (!start && !this.hushed) return;
    if (this.hushed) clearTimeout(this.hushed);
    this.hushed = setTimeout(() => {
      this.hushed = null;
      const track = this.leg?.voiceTrack;
      if (track && !this.done) track.enabled = true;
    }, HUSH_MS);
  }

  setRoute(route: CallRoute) {
    setCallRoute(route);
    this.set({ route });
  }

  /** Turns the agent's shared computer screen on or off in this 1:1 call. */
  async setScreen(on: boolean) {
    const sessionId = this.state.sessionId ?? this.leg?.session?.id;
    if (!sessionId || this.done) return;
    const prev = this.state.screenOn;
    this.set({ screenOn: on });
    try {
      const res = await this.o.api.liveVoice.setSessionScreen(this.o.orgId, sessionId, on);
      if (!this.done) this.set({ screenOn: res.screenOn });
    } catch {
      if (!this.done) this.set({ screenOn: prev });
    }
  }

  /** Clears the live file currently staged on this 1:1 call. */
  async clearStage() {
    const sessionId = this.state.sessionId ?? this.leg?.session?.id;
    if (!sessionId || this.done) return;
    const prev = this.state.stageWork;
    this.set({ stageWork: null });
    try {
      await this.o.api.liveVoice.clearSessionStage(this.o.orgId, sessionId);
    } catch {
      if (!this.done) this.set({ stageWork: prev });
    }
  }

  async stop() {
    if (this.done) return;
    const leg = this.leg;
    this.cleanup();
    this.set({ phase: this.state.phase === "failed" ? "failed" : "ended" });
    await leg?.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
  }

  private cleanup() {
    this.done = true;
    this.offEvent?.();
    this.offEvent = null;
    this.stopAppWatch?.();
    this.stopAppWatch = null;
    if (this.captionIdle) clearTimeout(this.captionIdle);
    if (this.hushed) clearTimeout(this.hushed);
    if (this.levels) {
      clearInterval(this.levels);
      this.levels = null;
    }
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic?.release();
    this.mic = null;
    if (!this.holdsAudio) return;
    this.holdsAudio = false;
    stopCallAudio();
    callActive.set(false);
  }
}
