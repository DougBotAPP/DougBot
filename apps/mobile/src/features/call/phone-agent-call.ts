import type { ApiClient } from "@dougbot/client";
import { type MediaStream, mediaDevices } from "react-native-webrtc";
import { readCookie } from "@/lib/auth";
import { serverUrl } from "@/lib/server";
import { callActive } from "./active";
import { openPhoneVoiceLeg, type PhoneVoiceLeg } from "./leg";
import { type CallLine, withLine } from "./logic";
import { type CallRoute, setCallRoute, startCallAudio, stopCallAudio } from "./route";

/**
 * A call with one agent from its DM, on the phone (ADR doug-0006, doug-0036, doug-0157):
 * opens on the workspace's configured voice engine — GPT-Live over WebRTC, or Gemini Live / the house voice
 * through the server's PCM16 relay (`VoiceRelay`). The server hands what is asked to the agent in its
 * conversation and gives its answer back to the voice; this side carries the audio, captions and route.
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
  /** It handed work to the agent and the answer has not been told yet. */
  working: boolean;
  /** Why it ended on its own ("connection_lost", what the model said); null while on, or ended by the person. */
  closedBy: string | null;
}

/** Words it says right after handing work over ("deixa eu ver") are not the answer yet. */
const FILLER_MS = 5000;
const CAPTION_IDLE_MS = 4200;
const LEVEL_MS = 250;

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
    working: false,
    closedBy: null,
  };
  private workingSince = 0;
  private listeners = new Set<() => void>();
  private mic: MediaStream | null = null;
  private webRtcAudioStarted = false;
  private leg: PhoneVoiceLeg | null = null;
  private done = false;
  private captionIdle: ReturnType<typeof setTimeout> | null = null;
  private levels: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly o: {
      api: ApiClient;
      orgId: string;
      agentId: string;
      channelId: string;
      language: string;
      serverUrl?: string;
      cookie?: () => Promise<string>;
      rules?: string;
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

  async start() {
    try {
      callActive.set(true);
      const cookie = await (this.o.cookie ? this.o.cookie() : readCookie()).catch(() => "");
      if (this.done) return this.cleanup();
      this.leg = await openPhoneVoiceLeg({
        serverUrl: this.o.serverUrl ?? serverUrl(),
        cookie,
        route: this.state.route,
        openWebRtcMic: async () => {
          this.mic = (await mediaDevices.getUserMedia({ audio: true, video: false })) as MediaStream;
          const track = this.mic.getAudioTracks()[0];
          if (!track) throw new Error("no microphone");
          if (this.done) {
            for (const t of this.mic.getTracks()) t.stop();
            throw new Error("ended");
          }
          track.enabled = this.state.micOn;
          startCallAudio(this.state.route);
          this.webRtcAudioStarted = true;
          return track;
        },
        start: (extra) =>
          this.o.api.liveVoice.startVoice(this.o.orgId, {
            ...extra,
            kind: "agent",
            agentId: this.o.agentId,
            channelId: this.o.channelId,
            language: this.o.language,
          }),
        handlers: {
          event: (e) => {
            if (e.type === "session.started") this.set({ phase: "live", startedAt: Date.now() });
            if (e.type === "session.output_transcript.delta" && e.delta) {
              if (this.state.working && Date.now() - this.workingSince > FILLER_MS) this.set({ working: false });
              this.caption("agent", e.delta);
            }
            if (e.type === "session.delegation.created") {
              this.workingSince = Date.now();
              this.set({ working: true });
            }
            if (e.type === "session.input_transcript.delta" && e.delta) this.caption("me", e.delta);
          },
          level: (level) => {
            if (this.done) return;
            const v = level > this.state.level ? level : this.state.level * 0.6;
            if (Math.abs(v - this.state.level) > 0.04 || (level === 0 && this.state.level !== 0))
              this.set({ level: level === 0 ? 0 : v });
          },
          closed: (reason) => {
            if (!this.done) this.set({ closedBy: reason });
            void this.stop();
          },
          // The server takes what it delegates, on its sideband or relay.
          delegation: () => {},
        },
      });
      if (!this.state.micOn) this.leg.setMic(false);
      if (this.o.rules) this.leg.instruct(this.o.rules);
      if (this.done) void this.leg.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
      else if (this.leg.pc) this.levels = setInterval(() => void this.readLevel(), LEVEL_MS);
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

  private async readLevel() {
    const pc = this.leg?.pc;
    if (!pc || this.done) return;
    try {
      const stats = (await pc.getStats()) as Map<string, Record<string, unknown>>;
      let level = 0;
      for (const r of stats.values())
        if (r.type === "inbound-rtp" && r.kind === "audio" && typeof r.audioLevel === "number")
          level = Math.max(level, Math.min(1, Math.sqrt(r.audioLevel) * 1.4));
      const v = level > this.state.level ? level : this.state.level * 0.6;
      if (Math.abs(v - this.state.level) > 0.04) this.set({ level: v });
    } catch {}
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
    this.leg?.setMic(on);
    this.set({ micOn: on });
  }

  /** "Parar": the agent's voice goes silent here at once and it is told to stop. */
  hush() {
    this.leg?.hush();
  }

  setRoute(route: CallRoute) {
    if (this.webRtcAudioStarted) setCallRoute(route);
    this.leg?.setRoute(route);
    this.set({ route });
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
    if (this.captionIdle) clearTimeout(this.captionIdle);
    if (this.levels) clearInterval(this.levels);
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic?.release();
    if (this.webRtcAudioStarted) {
      stopCallAudio();
      this.webRtcAudioStarted = false;
    }
    callActive.set(false);
  }
}
