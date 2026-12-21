import type { ApiClient } from "../../src/api/client";
import { commandHint } from "./command-hint";
import { openVoiceLeg, type VoiceLeg } from "./leg";
import { LocalMicrophone } from "./local-input";
import { SpeechPriority, SpeechWait } from "./speech-priority";

/**
 * A call with one agent (ADR doug-0006): the microphone and the agent's voice go between this
 * browser and OpenAI; the server hands what is asked to the agent in its conversation and gives its answer back to the
 * voice, so the chat shows the work while the person talks. This side only carries the audio and the captions.
 */

export interface AgentCallState {
  ambiguousCommand?: { button?: string };
  unavailableCommand?: string;
  voiceWait?: "waiting" | "slow";
  yielding?: boolean;
  phase: "connecting" | "live" | "ended" | "failed";
  error: unknown;
  micOn: boolean;
  /** What the agent is saying now, or what the person just said. */
  caption: { who: "agent" | "me"; text: string; provisional?: boolean } | null;
  startedAt: number;
}

const CAPTION_IDLE_MS = 1400;

export class AgentCall {
  private state: AgentCallState = {
    phase: "connecting",
    error: null,
    micOn: true,
    caption: null,
    startedAt: Date.now(),
  };
  private listeners = new Set<() => void>();
  private ctx: AudioContext | null = null;
  private mic: MediaStream | null = null;
  private leg: VoiceLeg | null = null;
  private device?: LocalMicrophone;
  private capture?: AudioWorkletNode;
  private audio: HTMLAudioElement | null = null;
  private analyser: AnalyserNode | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private readonly samples = new Float32Array(1024);
  private done = false;
  private captionIdle: ReturnType<typeof setTimeout> | null = null;
  private priorityTimer?: ReturnType<typeof setInterval>;
  private readonly speechWait = new SpeechWait();

  constructor(
    private readonly o: {
      api: { liveVoice: Pick<ApiClient["liveVoice"], "startVoice" | "endSession"> };
      orgId: string;
      agentId: string;
      channelId?: string;
      language: string;
      relayOrigin?: string;
      onPointChange?: () => void;
      onConnectionLost?: () => void;
      onSpokenSite?: (text: string, app: string) => void;
      onSpokenCancel?: () => void;
      onSpokenAction?: (action?: { app: string; approvalId: string }) => void;
      prioritizeMic?: boolean;
      controlOnly?: boolean;
      device?: { start(): Promise<string>; unhandled(text: string): void; handled?(): void };
      workletUrl?: string;
      foldBands?: (bins: Uint8Array, rate: number, out: Float32Array) => void;
    },
  ) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getState = () => this.state;

  private measure(analyser: AnalyserNode | null) {
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(this.samples);
    let energy = 0;
    for (const sample of this.samples) energy += sample * sample;
    const rms = Math.sqrt(energy / this.samples.length);
    return Math.min(1, Math.max(0, rms - 0.005) * 9);
  }

  microphoneLevel() {
    return !this.done && this.state.phase === "live" && this.state.micOn ? this.measure(this.micAnalyser) : 0;
  }

  loudness(includeMic = false) {
    if (this.done || this.state.phase !== "live") return 0;
    const input = includeMic ? this.microphoneLevel() : 0;
    return Math.max(input, this.state.yielding ? 0 : this.measure(this.analyser));
  }

  private listenForInterruption() {
    clearInterval(this.priorityTimer);
    const priority = new SpeechPriority();
    this.priorityTimer = setInterval(() => {
      if (!this.audio || this.state.phase !== "live" || !this.state.micOn) return;
      const now = performance.now();
      const input = this.measure(this.micAnalyser);
      const output = this.measure(this.analyser);
      const yielding = priority.sample(now, input, output);
      const voiceWait = this.speechWait.sample(now, input, output);
      if (voiceWait !== this.state.voiceWait) this.set({ voiceWait });
      this.yieldVoice(yielding);
    }, 32);
  }

  private endWait() {
    this.speechWait.finish();
    if (this.state.voiceWait) this.set({ voiceWait: undefined });
  }

  private yieldVoice(yielding: boolean) {
    if (!this.audio || !!this.state.yielding === yielding) return;
    this.audio.volume = yielding ? 0.12 : 1;
    this.set({ yielding });
  }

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
      this.o.foldBands?.(this.bins, this.ctx.sampleRate, out);
    }
  };
  private set(patch: Partial<AgentCallState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  async start() {
    try {
      this.ctx = new AudioContext();
      if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
      if (this.o.device) {
        // A server without personal Control must never get a regular agent
        // call as a substitute. This branch opens no socket or WebRTC leg.
        const ctx = this.ctx;
        const url = this.o.workletUrl;
        if (!url) throw new Error("Missing audio worklet");
        const [track, id] = await Promise.all([
          this.openMic(),
          this.o.device.start().then(async (id) => {
            if (this.done) await this.o.api.liveVoice.endSession(this.o.orgId, id).catch(() => {});
            else this.opened = id;
            return id;
          }),
          ctx.audioWorklet.addModule(url),
        ]);
        if (this.done) return;
        this.device = new LocalMicrophone(
          id,
          (type, text) => {
            if (!this.done && type === "session.pointer.activity") this.o.device?.handled?.();
            if (!this.done && type === "session.pointer.utterance") this.o.device?.unhandled(text);
          },
          (text) => this.caption("me", text, true),
          undefined,
          true,
        );
        const capture = new AudioWorkletNode(ctx, "dougbot-pcm", {
          processorOptions: { rate: 24000, prioritizeMic: true },
          numberOfInputs: 1,
          numberOfOutputs: 0,
        });
        this.capture = capture;
        capture.port.onmessage = (e) => {
          if (!this.done && this.state.micOn) this.device?.frame(e.data);
        };
        ctx.createMediaStreamSource(new MediaStream([track])).connect(capture);
        this.set({ phase: "live", startedAt: Date.now() });
        return;
      }
      const hint = this.o.prioritizeMic ? commandHint() : undefined;
      // The microphone and the session at once: neither waits for the other.
      this.leg = await openVoiceLeg(
        this.openMic(),
        async (extra) => {
          if (this.done) throw new Error("call ended");
          const opened = await this.o.api.liveVoice.startVoice(this.o.orgId, {
            ...extra,
            kind: "agent",
            agentId: this.o.agentId,
            channelId: this.o.channelId,
            language: this.o.language,
          });
          if (opened.transport !== "offer") {
            this.opened = opened.id;
            if (this.done) {
              void this.endOpened();
              throw new Error("call ended");
            }
          }
          return opened;
        },
        {
          relayOrigin: this.o.relayOrigin,
          workletUrl: this.o.workletUrl,
          prioritizeMic: this.o.prioritizeMic,
          controlOnly: this.o.controlOnly,
          event: (e) => {
            if (this.done) return;
            if (e.type === "session.started") this.set({ phase: "live", startedAt: Date.now() });
            if (
              e.type === "session.pointer.site" &&
              this.state.phase === "live" &&
              this.state.micOn &&
              typeof e.delta === "string" &&
              typeof e.app === "string"
            ) {
              this.endWait();
              this.o.onSpokenSite?.(e.delta, e.app);
            }
            if (
              e.type === "session.pointer.caption" &&
              this.state.phase === "live" &&
              this.state.micOn &&
              e.delta &&
              this.localMicrophone?.routing
            ) {
              this.endWait();
              this.caption("me", e.delta, true);
              return;
            }
            if (e.type === "session.point.cancelled") {
              if (this.state.caption?.provisional) this.set({ caption: null });
              this.o.onSpokenCancel?.();
            }
            if (
              e.type === "session.point.caption" &&
              this.o.prioritizeMic &&
              this.state.phase === "live" &&
              this.state.micOn &&
              !this.state.caption &&
              typeof e.delta === "string" &&
              e.delta.trim()
            ) {
              this.caption("me", e.delta, true);
              return;
            }
            if (e.type === "session.point.changed" && this.state.phase === "live") this.o.onPointChange?.();
            if (
              e.type === "session.point.ready" &&
              this.state.phase === "live" &&
              this.state.micOn &&
              typeof e.app === "string" &&
              typeof e.approvalId === "string" &&
              /^[a-f0-9-]{36}$/iu.test(e.approvalId)
            ) {
              this.endWait();
              this.o.onSpokenAction?.({ app: e.app, approvalId: e.approvalId });
            }
            const ambiguousCommand = hint?.(e.type, e.delta);
            if (ambiguousCommand && this.state.phase === "live") {
              this.endWait();
              this.set({ ambiguousCommand });
            }
            if (
              e.type === "session.command.unavailable" &&
              this.state.phase === "live" &&
              typeof e.requestId === "string" &&
              /^[a-f0-9-]{36}$/iu.test(e.requestId)
            )
              this.set({ unavailableCommand: e.requestId });
            if (e.type === "session.speech.started") {
              this.o.onSpokenAction?.();
              if (this.captionIdle) clearTimeout(this.captionIdle);
              if (this.o.prioritizeMic && this.state.micOn) this.speechWait.start();
              this.set({ caption: null, voiceWait: undefined, ambiguousCommand: undefined });
            }
            if (e.type === "session.output_transcript.delta" || e.type === "session.delegation.created") this.endWait();
            if (e.type === "session.output_transcript.delta" && e.delta) this.caption("agent", e.delta);
            if (e.type === "session.input_transcript.delta" && e.delta && this.state.caption?.who !== "agent")
              this.caption("me", e.delta);
          },
          voice: (stream) => {
            if (this.done || !this.ctx) return;
            this.yieldVoice(false);
            this.audio?.pause();
            this.audio = new Audio();
            this.audio.autoplay = true;
            this.audio.srcObject = stream;
            void this.audio.play().catch(() => {});
            this.analyser = this.ctx.createAnalyser();
            this.analyser.fftSize = this.samples.length;
            this.ctx.createMediaStreamSource(stream).connect(this.analyser);
            if (this.o.prioritizeMic) this.listenForInterruption();
          },
          closed: (reason) => {
            const lost = !this.done && reason === "connection_lost";
            void this.stop();
            if (lost) this.o.onConnectionLost?.();
          },
          // The server takes what it delegates, on its sideband (`agentCall`).
          delegation: () => {},
        },
      );
      if (this.done) void this.leg.close(() => this.endOpened());
      else if (!this.state.micOn) this.pointerInput(false);
    } catch (error) {
      if (this.done) return;
      this.set({ phase: "failed", error });
      this.cleanup();
      void this.endOpened();
    }
  }

  private async openMic(): Promise<MediaStreamTrack> {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const track = mic.getAudioTracks()[0];
    // Hung up while the browser asked: the microphone goes off again.
    if (this.done) {
      for (const track of mic.getTracks()) track.stop();
      throw new Error("call ended");
    }
    if (!track) throw new Error("no microphone");
    track.enabled = this.state.micOn;
    this.mic = mic;
    if (this.ctx) {
      this.micAnalyser = this.ctx.createAnalyser();
      this.micAnalyser.fftSize = this.samples.length;
      this.ctx.createMediaStreamSource(mic).connect(this.micAnalyser);
    }
    return track;
  }

  private caption(who: "agent" | "me", delta: string, provisional = false) {
    const was = this.state.caption;
    const text = was && !was.provisional && was.who === who ? `${was.text}${delta}` : delta.trimStart();
    // The latest words only: a caption line, not a transcript (the chat has the work).
    this.set({
      caption: {
        who,
        ...(provisional ? { provisional } : {}),
        text: text.length > 220 ? `…${text.slice(-220)}` : text,
      },
    });
    if (this.captionIdle) clearTimeout(this.captionIdle);
    this.captionIdle = setTimeout(() => this.set({ caption: null }), CAPTION_IDLE_MS * 3);
  }

  dismissCommandHint() {
    if (this.state.ambiguousCommand) this.set({ ambiguousCommand: undefined });
  }

  cloneLiveInput(): MediaStream | undefined {
    if (this.done || this.state.phase !== "live" || !this.state.micOn) return;
    const track = this.mic?.getAudioTracks()[0];
    if (!track?.enabled || track.muted || track.readyState !== "live") return;
    try {
      return new MediaStream([track.clone()]);
    } catch {
      return;
    }
  }

  pointerBrowser(app?: string, machineId?: string) {
    const leg = this.leg;
    if (this.o.onSpokenSite && leg && "pointerBrowser" in leg && leg.session.engine !== "gemini")
      leg.pointerBrowser(app ?? "", machineId);
  }

  get localOnly() {
    return !!this.device;
  }
  get localMicrophone() {
    if (this.device) return this.device;
    const leg = this.leg;
    if (this.o.prioritizeMic && leg && "local" in leg && leg.session.engine !== "gemini") return leg.local;
    return undefined;
  }
  // A disabled capture track still produces silence. Tell the pointer relay to
  // discard a pending recognition instead of treating that silence as consent.
  private pointerInput(on: boolean) {
    if (!on) this.device?.stop();
    const session = this.leg?.session;
    if (this.o.prioritizeMic && session?.transport === "relay" && session.engine !== "gemini") this.leg?.hear(on);
  }

  toggleMic() {
    const on = !this.state.micOn;
    if (!on) {
      if (this.state.caption?.provisional) this.set({ caption: null });
      this.endWait();
      this.yieldVoice(false);
    }
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = on;
    this.set({ micOn: on });
    if (!this.done) this.pointerInput(on);
  }

  private opened: string | null = null;

  get sessionId() {
    return this.opened;
  }

  private async endOpened() {
    const id = this.opened;
    this.opened = null;
    if (id) await this.o.api.liveVoice.endSession(this.o.orgId, id).catch(() => {});
  }

  async stop() {
    if (this.done) return;
    const leg = this.leg;
    this.cleanup();
    this.set({ phase: this.state.phase === "failed" ? "failed" : "ended" });
    if (leg) await leg.close(() => this.endOpened());
    else await this.endOpened();
  }

  private cleanup() {
    this.done = true;
    this.device?.stop();
    this.capture?.port.close();
    this.capture?.disconnect();
    clearInterval(this.priorityTimer);
    if (this.captionIdle) clearTimeout(this.captionIdle);
    this.speechWait.finish();
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.audio?.pause();
    if (this.audio) this.audio.srcObject = null;
    this.micAnalyser = null;
    this.analyser = null;
    void this.ctx?.close().catch(() => {});
  }
}
