import type { ApiClient } from "@dougbot/client";
import { openVoiceLeg, type VoiceLeg } from "./leg";
import { foldBands } from "./voice-wave";

/**
 * "Ouvir" (ADR doug-0006): a message told by voice, as a colleague would tell it, or a voice saying hello (`sample`). One
 * GPT-Live session that starts on silence; "Perguntar" swaps the silence for the microphone, so the person can
 * interrupt and ask. It closes by itself a few seconds after the voice goes quiet.
 */

export interface ListenState {
  phase: "connecting" | "speaking" | "waiting" | "ended" | "failed";
  error: unknown;
  asking: boolean;
  /** What the voice said so far. */
  said: string;
}

const QUIET_END_MS = 7000;
/** If it says nothing this long after connecting, it is asked once more to begin. */
const NUDGE_MS = 3500;

export class ListenCall {
  private state: ListenState = { phase: "connecting", error: null, asking: false, said: "" };
  private listeners = new Set<() => void>();
  private ctx: AudioContext | null = null;
  private leg: VoiceLeg | null = null;
  private mic: MediaStream | null = null;
  private analyser: AnalyserNode | null = null;
  private audio: HTMLAudioElement | null = null;
  private quiet: ReturnType<typeof setTimeout> | null = null;
  private nudge: ReturnType<typeof setTimeout> | null = null;
  private done = false;
  private level = 0;
  private levelAt = -1;
  private rmsBuf: Float32Array<ArrayBuffer> | null = null;

  constructor(
    private readonly o: {
      api: ApiClient;
      orgId: string;
      kind: "listen" | "sample";
      messageId?: string;
      agentId?: string | null;
      voice?: string | null;
      language: string;
    },
  ) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getState = () => this.state;
  private set(patch: Partial<ListenState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }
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
  private bins: Uint8Array<ArrayBuffer> | null = null;
  /** The voice telling, for the bar's wave (`VoiceWave`): always someone else's, so only `them`. */
  spectrum = (_me: Float32Array, them: Float32Array) => {
    if (!this.ctx || this.done || !this.analyser) return;
    if (this.bins?.length !== this.analyser.frequencyBinCount)
      this.bins = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteFrequencyData(this.bins);
    foldBands(this.bins, this.ctx.sampleRate, them);
  };

  async start() {
    try {
      this.ctx = new AudioContext();
      // Silence until the person asks something: the session needs a track to hear.
      const silence = this.ctx.createMediaStreamDestination();
      const track = silence.stream.getAudioTracks()[0];
      if (!track) throw new Error("no audio track");
      this.leg = await openVoiceLeg(
        track,
        (extra) =>
          this.o.api.liveVoice.startVoice(this.o.orgId, {
            ...extra,
            kind: this.o.kind,
            messageId: this.o.messageId,
            agentId: this.o.agentId,
            voice: this.o.voice,
            language: this.o.language,
          }),
        {
          event: (e) => {
            if (e.type === "session.started") {
              this.leg?.instruct("Begin now.");
              this.nudge = setTimeout(() => {
                if (!this.state.said)
                  this.leg?.say(
                    this.o.kind === "sample" ? "Hello, introduce yourself." : "Tell them what the message says.",
                  );
              }, NUDGE_MS);
            }
            if (e.type === "session.output_transcript.delta" && e.delta) {
              this.set({ said: this.state.said + e.delta, phase: "speaking" });
              this.armQuiet();
            }
            if (e.type === "session.input_transcript.delta") this.armQuiet();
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
        },
      );
      if (this.done) void this.leg.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
      else this.armQuiet(15_000);
    } catch (error) {
      this.set({ phase: "failed", error });
      this.cleanup();
    }
  }

  /** "Perguntar": the microphone goes in, so the person can interrupt and ask. */
  async ask() {
    if (!this.leg || this.state.asking || this.done) return;
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      if (this.done) {
        for (const t of mic.getTracks()) t.stop();
        return;
      }
      this.mic = mic;
      const track = mic.getAudioTracks()[0];
      if (track) this.leg.replaceInput(track);
      this.set({ asking: true });
      this.armQuiet(20_000);
    } catch (error) {
      if (!this.done) this.set({ error });
    }
  }

  private armQuiet(ms = QUIET_END_MS) {
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = setTimeout(
      () => {
        // Still talking (its audio plays after its words arrive): wait more.
        if (this.loudness() > 0.04) return this.armQuiet(1500);
        if (this.state.said) this.set({ phase: "waiting" });
        void this.stop();
      },
      this.state.asking ? Math.max(ms, 12_000) : ms,
    );
  }

  async stop() {
    if (this.done) return;
    this.done = true;
    const leg = this.leg;
    this.cleanup();
    this.set({ phase: this.state.phase === "failed" ? "failed" : "ended" });
    await leg?.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
  }

  private cleanup() {
    this.done = true;
    if (this.quiet) clearTimeout(this.quiet);
    if (this.nudge) clearTimeout(this.nudge);
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.srcObject = null;
      this.audio = null;
    }
    this.analyser = null;
    this.level = 0;
    this.levelAt = -1;
    void this.ctx?.close().catch(() => {});
  }
}
