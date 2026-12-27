import type { ApiClient, LiveCallStageWork, RealtimeConnection } from "@dougbot/client";
import { openVoiceLeg, type VoiceLeg } from "./leg";
import type { Caption } from "./room";
import { foldBands } from "./voice-wave";

/**
 * A call with one agent (ADR doug-0006): the microphone and the agent's voice go between this
 * browser and the voice engine; the server hands what is asked to the agent in its conversation and gives its answer back to the
 * voice, so the chat shows the work while the person talks. Also carries live screen-share and staged-file updates
 * over the user realtime socket so 1:1 calls share the full stage with voice rooms.
 */

export interface AgentCallState {
  phase: "connecting" | "live" | "ended" | "failed";
  error: unknown;
  micOn: boolean;
  /** The server's voice session id (available as soon as the session opens). */
  sessionId: string | null;
  /** Whether the agent's computer screen is currently shared on the call stage. */
  screenOn: boolean;
  /** Live file currently shown on the call stage (edited or explicitly presented by the agent). */
  stageWork: LiveCallStageWork | null;
  /** What the agent is saying now, or what the person just said. */
  caption: { who: "agent" | "me"; text: string } | null;
  /** Rolling captions for the full call stage. */
  captions: Caption[];
  startedAt: number;
}

const CAPTION_IDLE_MS = 1400;
const MAX_CAPTIONS = 30;

export class AgentCall {
  private state: AgentCallState = {
    phase: "connecting",
    error: null,
    micOn: true,
    sessionId: null,
    screenOn: false,
    stageWork: null,
    caption: null,
    captions: [],
    startedAt: Date.now(),
  };
  private listeners = new Set<() => void>();
  private ctx: AudioContext | null = null;
  private mic: MediaStream | null = null;
  private leg: VoiceLeg | null = null;
  private audio: HTMLAudioElement | null = null;
  private analyser: AnalyserNode | null = null;
  private level = 0;
  private levelAt = -1;
  private rmsBuf: Float32Array<ArrayBuffer> | null = null;
  private done = false;
  private captionIdle: ReturnType<typeof setTimeout> | null = null;
  private captionSeq = 0;
  private offEvent: (() => void) | null = null;

  constructor(
    private readonly o: {
      api: ApiClient;
      orgId: string;
      agentId: string;
      channelId: string;
      language: string;
      connection?: RealtimeConnection | null;
    },
  ) {}

  get channelId() {
    return this.o.channelId;
  }
  get agentId() {
    return this.o.agentId;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getState = () => this.state;
  loudness = () => {
    if (this.done || !this.analyser) {
      this.level = 0;
      return 0;
    }
    const now = performance.now();
    if (this.levelAt >= 0 && now - this.levelAt < 8) return this.level;
    if (!this.rmsBuf) this.rmsBuf = new Float32Array(512);
    this.analyser.getFloatTimeDomainData(this.rmsBuf);
    let sum = 0;
    for (let i = 0; i < this.rmsBuf.length; i++) {
      const v = this.rmsBuf[i]!;
      sum += v * v;
    }
    const raw = Math.min(1, Math.sqrt(sum / this.rmsBuf.length) * 9);
    const steps = this.levelAt >= 0 ? Math.max(1, (now - this.levelAt) / 16.67) : 1;
    this.levelAt = now;
    this.level = raw > this.level ? raw : this.level * 0.88 ** steps;
    return this.level;
  };
  private micAnalyser: AnalyserNode | null = null;
  private bins: Uint8Array<ArrayBuffer> | null = null;
  /** The call's two voices now, for the bar's wave (`VoiceWave`): the person's microphone in `me`, the agent in `them`. */
  spectrum = (me: Float32Array, them: Float32Array) => {
    if (!this.ctx || this.done) return;
    const sampleRate = this.ctx.sampleRate;
    const micAnalyser = this.state.micOn ? this.micAnalyser : null;
    if (micAnalyser) {
      if (this.bins?.length !== micAnalyser.frequencyBinCount)
        this.bins = new Uint8Array(micAnalyser.frequencyBinCount);
      micAnalyser.getByteFrequencyData(this.bins);
      foldBands(this.bins, sampleRate, me);
    }
    if (this.analyser) {
      if (this.bins?.length !== this.analyser.frequencyBinCount)
        this.bins = new Uint8Array(this.analyser.frequencyBinCount);
      this.analyser.getByteFrequencyData(this.bins);
      foldBands(this.bins, sampleRate, them);
    }
  };
  private set(patch: Partial<AgentCallState>) {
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
      this.ctx = new AudioContext();
      // The microphone and the session at once: neither waits for the other.
      this.leg = await openVoiceLeg(
        this.openMic(),
        async (extra) => {
          const started = await this.o.api.liveVoice.startVoice(this.o.orgId, {
            ...extra,
            kind: "agent",
            agentId: this.o.agentId,
            channelId: this.o.channelId,
            language: this.o.language,
          });
          if ("id" in started && typeof started.id === "string" && !this.done) {
            this.set({ sessionId: started.id });
          }
          return started;
        },
        {
          event: (e) => {
            if (e.type === "session.started") this.set({ phase: "live", startedAt: Date.now() });
            if (e.type === "session.output_transcript.delta" && e.delta) this.caption("agent", e.delta);
            if (e.type === "session.input_transcript.delta" && e.delta) this.caption("me", e.delta);
          },
          voice: (stream) => {
            if (this.done) return;
            if (this.audio) {
              this.audio.pause();
              this.audio.srcObject = null;
            }
            this.audio = new Audio();
            this.audio.autoplay = true;
            this.audio.srcObject = stream;
            void this.audio.play().catch(() => {});
            if (!this.ctx) return;
            this.analyser = this.ctx.createAnalyser();
            this.analyser.fftSize = 1024;
            this.ctx.createMediaStreamSource(stream).connect(this.analyser);
          },
          closed: () => void this.stop(),
          // The server takes what it delegates, on its sideband (`agentCall`).
          delegation: () => {},
        },
      );
      if (!this.done && !this.state.sessionId && this.leg.session?.id) {
        this.set({ sessionId: this.leg.session.id });
      }
      if (this.done) void this.leg.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
    } catch (error) {
      if (!this.done) this.set({ phase: "failed", error });
      this.cleanup();
    }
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

  /** Clears the live file currently shown on this 1:1 call's stage. */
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

  private async openMic(): Promise<MediaStreamTrack> {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    // Hung up while the browser asked: stop all tracks and abort before attaching.
    if (this.done) {
      for (const t of mic.getTracks()) t.stop();
      throw new Error("call ended");
    }
    const track = mic.getAudioTracks()[0];
    if (!track) {
      for (const t of mic.getTracks()) t.stop();
      throw new Error("no microphone");
    }
    this.mic = mic;
    if (this.ctx) {
      this.micAnalyser = this.ctx.createAnalyser();
      this.micAnalyser.fftSize = 1024;
      this.ctx.createMediaStreamSource(mic).connect(this.micAnalyser);
    }
    return track;
  }

  private caption(who: "agent" | "me", delta: string) {
    const was = this.state.caption;
    const text = was && was.who === who ? `${was.text}${delta}` : delta.trimStart();
    const trimmed = text.length > 220 ? `…${text.slice(-220)}` : text;
    const targetWho = who === "agent" ? (`agent:${this.o.agentId}` as const) : ("person:me" as const);
    const now = Date.now();
    const list = [...this.state.captions];
    const last = list[list.length - 1];
    if (last && last.who === targetWho && last.live) {
      list[list.length - 1] = { ...last, text: trimmed, at: now };
    } else {
      if (last?.live) list[list.length - 1] = { ...last, live: false };
      list.push({ who: targetWho, text: trimmed, at: now, live: true, n: ++this.captionSeq });
    }
    // The latest words only: a caption line, not a transcript (the chat has the work).
    this.set({ caption: { who, text: trimmed }, captions: list.slice(-MAX_CAPTIONS) });
    if (this.captionIdle) clearTimeout(this.captionIdle);
    this.captionIdle = setTimeout(() => {
      const next = this.state.captions.map((c) => (c.live ? { ...c, live: false } : c));
      this.set({ caption: null, captions: next });
    }, CAPTION_IDLE_MS * 3);
  }

  toggleMic() {
    const on = !this.state.micOn;
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = on;
    this.set({ micOn: on });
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
    if (this.captionIdle) clearTimeout(this.captionIdle);
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio = null;
    }
    this.analyser = null;
    this.micAnalyser = null;
    this.level = 0;
    this.levelAt = -1;
    void this.ctx?.close().catch(() => {});
  }
}
