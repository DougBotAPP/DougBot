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
  private frame = 0;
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
  loudness = () => this.level;
  private micAnalyser: AnalyserNode | null = null;
  private bins: Uint8Array<ArrayBuffer> | null = null;
  /** The call's two voices now, for the bar's wave (`VoiceWave`): the person's microphone in `me`, the agent in `them`. */
  spectrum = (me: Float32Array, them: Float32Array) => {
    if (!this.ctx || this.done) return;
    for (const [analyser, out] of [
      [this.state.micOn ? this.micAnalyser : null, me],
      [this.analyser, them],
    ] as const) {
      if (!analyser) continue;
      if (this.bins?.length !== analyser.frequencyBinCount) this.bins = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteFrequencyData(this.bins);
      foldBands(this.bins, this.ctx.sampleRate, out);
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
            this.audio = new Audio();
            this.audio.autoplay = true;
            this.audio.srcObject = stream;
            void this.audio.play().catch(() => {});
            if (!this.ctx) return;
            this.analyser = this.ctx.createAnalyser();
            this.analyser.fftSize = 1024;
            this.ctx.createMediaStreamSource(stream).connect(this.analyser);
            this.loop();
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
      this.set({ phase: "failed", error });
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
    const track = mic.getAudioTracks()[0];
    // Hung up while the browser asked: the microphone goes off again.
    if (this.done) for (const t of mic.getTracks()) t.stop();
    if (!track) throw new Error("no microphone");
    this.mic = mic;
    if (this.ctx && !this.done) {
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

  private loop() {
    const buf = new Float32Array(512);
    const tick = () => {
      if (this.done || !this.analyser) return;
      this.analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const level = Math.min(1, Math.sqrt(sum / buf.length) * 9);
      this.level = level > this.level ? level : this.level * 0.88;
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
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
    cancelAnimationFrame(this.frame);
    if (this.captionIdle) clearTimeout(this.captionIdle);
    for (const t of this.mic?.getAudioTracks() ?? []) t.stop();
    this.audio?.pause();
    void this.ctx?.close().catch(() => {});
  }
}
