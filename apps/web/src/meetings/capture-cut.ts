/**
 * Cuts a recording's sound into pieces to transcribe (docs/adr/doug-0126-meeting-bot.md, "Recording from the person's
 * browser"): one per stretch of speech, ended at a pause so no word is split, and nothing at all while nobody speaks.
 */
export const RATE = 16_000;
/** The worklet's frame (`CAPTURE_WORKLET`): 40 ms. */
export const FRAME_MS = 40;
/** Louder than this, somebody speaks (the share of full scale, as RMS). */
const VOICE = 0.006;
/** Kept before the first sound, so a word's soft start isn't lost. */
const LEAD = 6;
/** A pause that ends a piece already long enough, and one that ends any. */
const PAUSE = 15;
const LONG_PAUSE = 35;
const ENOUGH = 100;
/** The longest piece (15 s); past it the cut falls in the quietest moment of its last 3 s. */
const MOST = 375;
const LOOK_BACK = 75;
/** Less voice than this in a whole piece is a click or a cough. */
const LEAST_VOICE = 6;

export interface Piece {
  /** When it starts, in the time `push` was given. */
  startMs: number;
  pcm: Int16Array;
}

interface Frame {
  pcm: Int16Array;
  level: number;
  at: number;
}

export function levelOf(pcm: Int16Array): number {
  let sum = 0;
  for (const s of pcm) sum += s * s;
  return pcm.length ? Math.sqrt(sum / pcm.length) / 0x8000 : 0;
}

export class PieceCutter {
  private frames: Frame[] = [];
  private speaking = false;
  private quiet = 0;

  constructor(private readonly emit: (piece: Piece) => void) {}

  push(pcm: Int16Array, at: number) {
    const last = this.frames.at(-1);
    // The sound stopped coming for a while (a tab that plays nothing sends nothing): what came before is a piece.
    if (last && at - last.at > LONG_PAUSE * FRAME_MS) this.flush();
    const level = levelOf(pcm);
    this.frames.push({ pcm, level, at });
    if (level >= VOICE) {
      this.speaking = true;
      this.quiet = 0;
    } else this.quiet += 1;
    if (!this.speaking) {
      if (this.frames.length > LEAD) this.frames.shift();
      return;
    }
    const spoken = this.frames.length - this.quiet;
    if (this.quiet >= LONG_PAUSE || (this.quiet >= PAUSE && spoken >= ENOUGH)) this.flush();
    else if (this.frames.length >= MOST) this.cutAtQuietest();
  }

  /** The piece under way, when its last sound is older than a long pause (the frames stopped coming). */
  settle(now: number) {
    const last = this.frames.at(-1);
    if (this.speaking && last && now - last.at > LONG_PAUSE * FRAME_MS) this.flush();
  }

  /** Ends the piece under way: at a pause, and when the recording stops. */
  flush() {
    const frames = this.frames;
    const lead = frames.slice(-LEAD);
    this.frames = this.quiet >= LEAD ? lead : [];
    const had = this.speaking;
    const quiet = this.quiet;
    this.speaking = false;
    this.quiet = this.frames.length;
    // The pause at its end stays out, but for a breath.
    if (had) this.send(frames.slice(0, frames.length - Math.max(0, quiet - LEAD)));
  }

  private cutAtQuietest() {
    let cut = this.frames.length - 1;
    for (let i = cut; i >= this.frames.length - LOOK_BACK; i--) {
      if (this.frames[i]!.level < this.frames[cut]!.level) cut = i;
    }
    const rest = this.frames.slice(cut + 1);
    this.send(this.frames.slice(0, cut + 1));
    this.frames = rest;
    this.speaking = rest.some((f) => f.level >= VOICE);
    this.quiet = 0;
    for (let i = rest.length - 1; i >= 0 && rest[i]!.level < VOICE; i--) this.quiet += 1;
  }

  private send(frames: Frame[]) {
    if (frames.filter((f) => f.level >= VOICE).length < LEAST_VOICE) return;
    const pcm = new Int16Array(frames.reduce((n, f) => n + f.pcm.length, 0));
    let at = 0;
    for (const f of frames) {
      pcm.set(f.pcm, at);
      at += f.pcm.length;
    }
    this.emit({ startMs: Math.max(0, Math.round(frames[0]!.at)), pcm });
  }
}

const LITTLE_ENDIAN = new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;
const RIFF_TAG = [0x52, 0x49, 0x46, 0x46] as const;
const WAVE_FMT_TAG = [0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20] as const;
const DATA_TAG = [0x64, 0x61, 0x74, 0x61] as const;

type Base64Bytes = Uint8Array & { toBase64?: () => string };

/** The piece as a WAV file (16-bit mono), in base64. */
export function wavBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(44 + pcm.length * 2) as Base64Bytes;
  const view = new DataView(bytes.buffer);
  bytes.set(RIFF_TAG, 0);
  view.setUint32(4, bytes.length - 8, true);
  bytes.set(WAVE_FMT_TAG, 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(DATA_TAG, 36);
  view.setUint32(40, pcm.length * 2, true);
  if (LITTLE_ENDIAN) {
    bytes.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 44);
  } else {
    for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i] ?? 0, true);
  }
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(parts.join(""));
}
