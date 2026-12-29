import { type AgentCallOptions, AgentSession, type AgentSessionState } from "@dougbot/client/lib/agent-call";
import { openVoiceLeg, type VoiceLeg } from "./leg";
import type { Caption } from "./room";
import { foldBands } from "./voice-wave";

interface History {
  captions: Caption[];
}
export type AgentCallState = AgentSessionState & History;

export class AgentCall extends AgentSession<History, VoiceLeg> {
  constructor(o: AgentCallOptions) {
    super(o, { captions: [] });
  }
  private captionSeq = 0;
  private ctx: AudioContext | null = null;
  protected mic: MediaStream | null = null;
  private audio: HTMLAudioElement | null = null;
  private analyser: AnalyserNode | null = null;
  private level = 0;
  private frame = 0;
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

  protected async open() {
    this.ctx = new AudioContext();
    // The microphone and the session at once: neither waits for the other.
    return openVoiceLeg(
      this.openMic(),
      async (extra) => {
        if (this.done) throw new Error("call ended");
        const started = await this.o.api.liveVoice.startVoice(this.o.orgId, {
          ...extra,
          kind: "agent",
          agentId: this.o.agentId,
          channelId: this.o.channelId,
          language: this.o.language,
        });
        if ("id" in started && typeof started.id === "string") {
          this.sessionStarted(started.id);
        }
        return started;
      },
      {
        event: (e) => this.voiceEvent(e),
        voice: (stream) => {
          if (this.done) return;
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
  }
  private async openMic(): Promise<MediaStreamTrack> {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const track = mic.getAudioTracks()[0];
    // Hung up while the browser asked: the microphone goes off again.
    if (this.done || !track) {
      for (const t of mic.getTracks()) t.stop();
      throw new Error("no microphone");
    }
    track.enabled = this.state.micOn;
    this.mic = mic;
    if (this.ctx) {
      this.micAnalyser = this.ctx.createAnalyser();
      this.micAnalyser.fftSize = 1024;
      this.ctx.createMediaStreamSource(mic).connect(this.micAnalyser);
    }
    return track;
  }

  protected history({ who, text: trimmed }: NonNullable<AgentCallState["caption"]>) {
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

    return { captions: list.slice(-30) };
  }
  protected override idle() {
    return { captions: this.state.captions.map((c) => (c.live ? { ...c, live: false } : c)) };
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

  protected release() {
    if (this.frame) cancelAnimationFrame(this.frame);
    for (const t of this.mic?.getAudioTracks() ?? []) t.stop();
    this.mic = null;
    this.audio?.pause();
    void this.ctx?.close().catch(() => {});
  }
}
