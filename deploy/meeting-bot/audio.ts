import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * PulseAudio null-sink capture with speaker-change chunking & sample-clock drift correction
 * (docs/adr/doug-0126-meeting-bot.md).
 *
 * - Runs only AFTER the transparency gate is confirmed (never started before).
 * - Samples PCM 16 kHz mono (`parec` on `<sink>.monitor`, `module-suspend-on-idle` disabled).
 * - Tracks sample clock vs monotonic clock; drift > 200 ms inserts silence padding and emits `gap_marked`.
 * - Cuts WebM/Opus chunks on DOM speaker changes (min 3 s, target 6-12 s, max 20 s) with 300 ms overlap.
 * - Discards incoming audio immediately while `paused` (never queues paused audio).
 */

export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SAMPLE = 2; // s16le mono
export const BYTES_PER_MS = (SAMPLE_RATE * BYTES_PER_SAMPLE) / 1000; // 32 bytes/ms
export const MIN_CHUNK_MS = 3_000;
export const TARGET_CHUNK_MS = 9_000;
export const MAX_CHUNK_MS = 20_000;
export const INTERACTIVE = {
  min: 1500,
  target: 4500,
  max: 10_000,
  frame: 20,
  preroll: 250,
  /** Natural mid-sentence breath tolerance so Doug never slices a human's thought in half. */
  silence: 750,
  short: 200,
  /** Sustained remote speech required to trigger local barge-in (ignores coughs, clicks and keyboard noise). */
  bargeInMs: 260,
  bargeInRms: 260,
} as const;
export const OVERLAP_MS = 300;
export const DRIFT_CORRECTION_MS = 200;
/** Chunks up to this duration (all interactive turns + short passive turns) use a zero-FFmpeg 44-byte WAV header. */
export const WAV_FAST_PATH_MAX_MS = INTERACTIVE.max + OVERLAP_MS;

export interface AudioChunkReady {
  bytes: Uint8Array;
  contentType: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  speakers: Array<{ name: string; shareMs: number }>;
  confidence: "high" | "medium" | "low";
}

/** Simple RMS voice activity detector on 16-bit signed LE PCM. */
export function hasSpeechEnergy(pcm: Uint8Array, threshold = 180): boolean {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let sumSq = 0;
  const count = Math.floor(pcm.byteLength / 2);
  if (count === 0) return false;
  for (let i = 0; i < count; i += 4) {
    const s = view.getInt16(i * 2, true);
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, Math.ceil(count / 4)));
  return rms >= threshold;
}

/** Wraps raw 16 kHz mono s16le PCM in a 44-byte RIFF/WAV header in-memory (no subprocess). */
export function encodePcmToWav(pcm: Uint8Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x52494646, false); // "RIFF"
  view.setUint32(4, 36 + pcm.byteLength, true);
  view.setUint32(8, 0x57415645, false); // "WAVE"
  view.setUint32(12, 0x666d7420, false); // "fmt "
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * BYTES_PER_SAMPLE, true);
  view.setUint16(32, BYTES_PER_SAMPLE, true);
  view.setUint16(34, BYTES_PER_SAMPLE * 8, true);
  view.setUint32(36, 0x64617461, false); // "data"
  view.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}

/** Encodes raw 16 kHz mono s16le PCM to WebM/Opus (24 kbps) using ffmpeg. */
export async function encodePcmToWebmOpus(pcm: Uint8Array): Promise<Uint8Array> {
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-loglevel",
      "error",
      "-f",
      "s16le",
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      "1",
      "-i",
      "pipe:0",
      "-c:a",
      "libopus",
      "-b:a",
      "24k",
      "-application",
      "voip",
      "-f",
      "webm",
      "pipe:1",
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  proc.stdin.write(pcm);
  proc.stdin.end();
  const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
  await proc.exited;
  return out;
}

export class SpeakerAudioCapturer {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private paused = false;
  private stopped = false;
  private startedAtMonoMs = 0;
  private totalSamplesMs = 0;
  private pending = Promise.resolve();
  private partial = new Uint8Array();
  private voicedMs = 0;
  private quietMs = 0;
  private speaking = false;
  private participantActive = false;
  private lastParticipantVoiceAtMs: number | null = null;
  private assistantSpeaking = false;
  private bargeInVoicedMs = 0;
  private bargeInFired = false;
  private preroll = new Uint8Array();
  private pcmChunks: Uint8Array[] = [];
  private pcmBytes = 0;
  private overlapTail: Uint8Array = new Uint8Array(0);
  private currentSpeaker = "";
  private speakerMs = new Map<string, number>();
  private lastSpeakerTickMs = 0;

  constructor(
    private readonly sinkMonitor: string,
    private readonly callbacks: {
      onChunk: (chunk: AudioChunkReady) => void;
      onDriftGap: (startMs: number, endMs: number) => void;
      /** Real-time remote speech state changes (20 ms VAD resolution) for floor-wait & attentive avatar. */
      onParticipantSpeech?: (speaking: boolean, speaker: string) => void;
      /** Fired when a participant speaks continuously over Doug (>= 260 ms) so Doug yields immediately. */
      onBargeIn?: (speaker: string) => void;
    },
    private readonly options: { interactive?: boolean } = {},
  ) {}

  /** Informs the capturer whether Doug is currently speaking so sustained remote audio triggers barge-in. */
  setAssistantSpeaking(speaking: boolean) {
    if (this.assistantSpeaking === speaking) return;
    this.assistantSpeaking = speaking;
    this.bargeInVoicedMs = 0;
    this.bargeInFired = false;
  }

  /** Live snapshot of remote speech activity on the meeting audio monitor. */
  getSpeechActivity(): { speaking: boolean; silenceMs: number | null; speaker: string | null } {
    const silenceMs = this.participantActive
      ? 0
      : this.lastParticipantVoiceAtMs !== null
        ? Math.max(0, Math.round(performance.now() - this.lastParticipantVoiceAtMs))
        : null;
    return {
      speaking: this.participantActive,
      silenceMs,
      speaker: this.currentSpeaker || null,
    };
  }

  setPaused(paused: boolean) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      // Discard any buffered unemitted audio immediately when entering paused state
      this.pcmChunks = [];
      this.pcmBytes = 0;
      this.overlapTail = new Uint8Array(0);
      this.speakerMs.clear();
      this.partial = new Uint8Array();
      this.resetVoice();
    }
  }

  /** Called by the DOM poller (~250 ms) with the currently active speaker name(s). */
  observeSpeaker(speakerName: string) {
    const now = performance.now();
    if (this.lastSpeakerTickMs === 0) this.lastSpeakerTickMs = now;
    const dt = Math.max(0, Math.min(2000, now - this.lastSpeakerTickMs));
    this.lastSpeakerTickMs = now;

    if (this.paused) return;
    const norm = speakerName.trim();
    if (norm) {
      this.speakerMs.set(norm, (this.speakerMs.get(norm) ?? 0) + dt);
    }

    const bufferedMs = this.pcmBytes / BYTES_PER_MS;
    if (
      norm &&
      this.currentSpeaker &&
      norm !== this.currentSpeaker &&
      bufferedMs >= (this.options.interactive ? INTERACTIVE.min : MIN_CHUNK_MS)
    ) {
      void this.flushChunk();
    }
    if (norm) this.currentSpeaker = norm;
  }

  start() {
    if (this.proc || this.stopped) return;
    this.startedAtMonoMs = performance.now();
    this.proc = Bun.spawn(
      [
        "parec",
        "--device",
        this.sinkMonitor,
        "--format=s16le",
        `--rate=${SAMPLE_RATE}`,
        "--channels=1",
        "--latency-msec=100",
      ],
      { env: { ...process.env, ...PULSE_ENV }, stdout: "pipe", stderr: "ignore" },
    );
    void this.readLoop();
  }

  private async readLoop() {
    const stdout = this.proc?.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || this.stopped) break;
        if (!value || value.byteLength === 0) continue;

        const driftMs =
          performance.now() - this.startedAtMonoMs - this.totalSamplesMs - value.byteLength / BYTES_PER_MS;
        if (driftMs > DRIFT_CORRECTION_MS) {
          const start = Math.round(this.totalSamplesMs);
          const pad = Math.min(5000, Math.floor(driftMs));
          if (!this.paused) this.callbacks.onDriftGap(start, start + pad);
          this.acceptPcm(new Uint8Array(pad * BYTES_PER_MS));
        }
        this.acceptPcm(value);
      }
    } finally {
      reader.releaseLock();
    }
  }

  private resetVoice() {
    this.voicedMs = 0;
    this.quietMs = 0;
    this.speaking = false;
    this.bargeInVoicedMs = 0;
    this.bargeInFired = false;
    if (this.participantActive) {
      this.participantActive = false;
      this.callbacks.onParticipantSpeech?.(false, this.currentSpeaker);
    }
    this.preroll = new Uint8Array();
  }

  /** PCM arrives in arbitrary pipe reads. Only complete 20 ms frames advance the interactive detector. */
  acceptPcm(value: Uint8Array) {
    if (this.stopped) return;
    if (this.paused) {
      this.totalSamplesMs += value.length / BYTES_PER_MS;
      return;
    }
    if (!this.options.interactive) {
      this.totalSamplesMs += value.length / BYTES_PER_MS;
      this.pcmChunks.push(value);
      this.pcmBytes += value.length;
      const ms = this.pcmBytes / BYTES_PER_MS;
      if (ms >= MAX_CHUNK_MS || (ms >= TARGET_CHUNK_MS && !hasSpeechEnergy(value, 140))) void this.flushChunk();
      return;
    }
    const p = INTERACTIVE;
    const frameBytes = p.frame * BYTES_PER_MS;
    const bytes = Buffer.concat([this.partial, value]);
    let offset = 0;
    for (; offset + frameBytes <= bytes.length; offset += frameBytes) {
      const frame = bytes.subarray(offset, offset + frameBytes);
      this.totalSamplesMs += p.frame;
      this.speaking = hasSpeechEnergy(frame, this.speaking ? 140 : 220);
      if (this.speaking) {
        this.lastParticipantVoiceAtMs = performance.now();
        if (!this.participantActive) {
          this.participantActive = true;
          this.callbacks.onParticipantSpeech?.(true, this.currentSpeaker);
        }
        if (this.assistantSpeaking && !this.bargeInFired && hasSpeechEnergy(frame, p.bargeInRms)) {
          this.bargeInVoicedMs += p.frame;
          if (this.bargeInVoicedMs >= p.bargeInMs) {
            this.bargeInFired = true;
            this.callbacks.onBargeIn?.(this.currentSpeaker);
          }
        }
      } else {
        this.bargeInVoicedMs = Math.max(0, this.bargeInVoicedMs - p.frame);
        if (this.participantActive && this.quietMs >= 300) {
          this.participantActive = false;
          this.callbacks.onParticipantSpeech?.(false, this.currentSpeaker);
        }
      }
      if (!this.speaking && !this.pcmBytes) {
        this.preroll = Buffer.concat([this.preroll, frame]).subarray(-p.preroll * BYTES_PER_MS);
        this.overlapTail = new Uint8Array();
        continue;
      }
      if (!this.pcmBytes && this.preroll.length) {
        this.pcmChunks.push(this.preroll);
        this.pcmBytes += this.preroll.length;
      }
      this.pcmChunks.push(frame);
      this.pcmBytes += frame.length;
      this.voicedMs += this.speaking ? p.frame : 0;
      this.quietMs = this.speaking ? 0 : this.quietMs + p.frame;
      const elapsed = this.pcmBytes / BYTES_PER_MS;
      const boundary = this.quietMs >= p.silence;
      if (elapsed >= p.max || (boundary && (elapsed >= p.target || this.voicedMs >= p.short))) void this.flushChunk();
      else if (boundary) {
        // A click followed by silence must not accumulate toward the next short utterance.
        this.pcmChunks = [];
        this.pcmBytes = 0;
        this.speakerMs.clear();
        this.resetVoice();
      }
    }
    this.partial = new Uint8Array(bytes.subarray(offset));
  }

  flushChunk(): Promise<void> {
    if (!this.pcmBytes || (!this.options.interactive && this.pcmBytes < MIN_CHUNK_MS * BYTES_PER_MS * 0.5))
      return this.pending;
    const body = Buffer.concat(this.pcmChunks, this.pcmBytes);
    this.pcmChunks = [];
    this.pcmBytes = 0;
    const speakers = [...this.speakerMs.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, shareMs]) => ({ name, shareMs: Math.round(shareMs) }));
    this.speakerMs.clear();
    const voiced = this.options.interactive ? this.voicedMs >= INTERACTIVE.short : hasSpeechEnergy(body);
    this.resetVoice();
    if (!voiced) {
      this.overlapTail = new Uint8Array();
      return this.pending;
    }
    // Never use the previous utterance as evidence of fresh speech.
    const combined = Buffer.concat([this.overlapTail, body]);
    this.overlapTail = new Uint8Array(combined.subarray(-OVERLAP_MS * BYTES_PER_MS));
    const durationMs = Math.round(combined.length / BYTES_PER_MS);
    const endMs = Math.round(this.totalSamplesMs);
    const startMs = Math.max(0, endMs - durationMs);
    const useWav = Boolean(this.options.interactive) || durationMs <= WAV_FAST_PATH_MAX_MS;
    this.pending = this.pending
      .then(async () => {
        const bytes = useWav ? encodePcmToWav(combined) : await encodePcmToWebmOpus(combined);
        if (!bytes.length) throw new Error("empty audio encode");
        this.callbacks.onChunk({
          bytes,
          contentType: useWav ? "audio/wav" : "audio/webm",
          startMs,
          endMs,
          durationMs,
          speakers: speakers.slice(0, 2),
          confidence: speakers.length === 1 ? "high" : speakers.length > 1 ? "low" : "medium",
        });
      })
      .catch(() => this.callbacks.onDriftGap(startMs, endMs));
    return this.pending;
  }

  async stop() {
    this.stopped = true;
    try {
      this.proc?.kill();
    } catch {}
    this.proc = null;
    if (!this.paused) await this.flushChunk();
    await this.pending;
  }
}

/**
 * The one address everything that plays or records uses. Each program finds PulseAudio through its own HOME otherwise,
 * and Chrome's is a folder of its own: it found none, played to nobody, and the recorder heard silence.
 */
export const PULSE_SOCKET = join(tmpdir(), "dougbot-pulse", "native");
export const PULSE_ENV = { PULSE_SERVER: `unix:${PULSE_SOCKET}` } as const;

async function hasSink(sinkName: string): Promise<boolean> {
  const proc = Bun.spawn(["pactl", "list", "short", "sinks"], {
    env: { ...process.env, ...PULSE_ENV },
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = await new Response(proc.stdout).text();
  return (await proc.exited) === 0 && out.split("\n").some((line) => line.split("\t")[1] === sinkName);
}

/**
 * The container's PulseAudio with a null sink, started once and checked: null when it can't be had, and then no session
 * may go on, since it would sit in a call hearing nothing. `-n` leaves out the default modules, `module-suspend-on-idle`
 * among them, so the sample clock never stalls in silence.
 */
export async function ensurePulseNullSink(sinkName = "dougbot_meeting"): Promise<string | null> {
  if (!Bun.which("pulseaudio") || !Bun.which("pactl") || !Bun.which("parec")) return null;
  try {
    if (await hasSink(sinkName)) return `${sinkName}.monitor`;
    const dir = dirname(PULSE_SOCKET);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(PULSE_SOCKET)) unlinkSync(PULSE_SOCKET);
    Bun.spawn(
      [
        "pulseaudio",
        "-n",
        "--daemonize=no",
        "--use-pid-file=no",
        "--exit-idle-time=-1",
        "--disallow-exit",
        `--load=module-null-sink sink_name=${sinkName}`,
        `--load=module-native-protocol-unix auth-anonymous=1 socket=${PULSE_SOCKET}`,
      ],
      // The container's own HOME is read-only: PulseAudio keeps its files beside the socket.
      { env: { ...process.env, HOME: dir, XDG_RUNTIME_DIR: dir }, stdout: "ignore", stderr: "ignore" },
    );
    for (let i = 0; i < 50; i++) {
      await Bun.sleep(100);
      if (await hasSink(sinkName)) return `${sinkName}.monitor`;
    }
  } catch {}
  return null;
}
