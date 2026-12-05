import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * How long a recording is, measured by this server from its bytes (docs/adr/doug-0135-doug-wallet.md §8.6): what the
 * wallet relay charges a transcription by, never a length the sender states. ffmpeg decodes the sound to 16 kHz mono
 * samples, as a transcription engine hears it, and the samples are counted (`decoded`): timestamps the sender wrote
 * can't shrink it. The length billed is the larger of that and the container's own `Duration:`. When nothing decodes,
 * the container's duration (`container`); when neither can be read, or the decoding ran past its deadline, a bound
 * from the size at a low bitrate (`AUDIO_FLOOR_BYTES_PER_SECOND`), which never charges less than the sound can hold.
 */
export type AudioLength = (audio: Uint8Array) => Promise<{ seconds: number; by: "decoded" | "container" | "size" }>;

/** 16 kbit/s: below what any voice recording the apps make uses, so a size-based length is an upper bound. */
export const AUDIO_FLOOR_BYTES_PER_SECOND = 2000;

/** What the decoder writes: 16 kHz, one channel, 16-bit samples. */
const SAMPLE_RATE = 16_000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;

/**
 * The containers ffmpeg may read here: the recordings the relay takes. Never a playlist or a list of other files
 * (`hls`, `concat`, …), and only the file given (`-protocol_whitelist file`).
 */
const DEMUXERS = "mov,matroska,ogg,mp3,wav,flac,aac,amr,amrnb,amrwb,caf,aiff,w64,asf,mpegts";

const clock = (h: string, m: string, s: string) => Number(h) * 3600 + Number(m) * 60 + Number(s);

/** The container's own duration in ffmpeg's output (`Duration:`); null when it says none. */
export function containerDurationOf(out: string): number | null {
  const duration = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(out);
  if (!duration) return null;
  const seconds = clock(duration[1] as string, duration[2] as string, duration[3] as string);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/**
 * The length billed from what was measured: the larger of the samples decoded and the container's duration
 * (`decoded` whenever samples were); the container's alone when nothing decoded; null when neither.
 */
export function audioLengthOf(
  decodedBytes: number,
  container: number | null,
): { seconds: number; by: "decoded" | "container" } | null {
  const decoded = decodedBytes / BYTES_PER_SECOND;
  if (decoded > 0) return { seconds: Math.max(decoded, container ?? 0), by: "decoded" };
  if (container !== null) return { seconds: container, by: "container" };
  return null;
}

/** The size-based bound: what the bytes can hold at the floor bitrate, at least a second. */
export const sizeBoundSeconds = (bytes: number) => Math.max(1, Math.ceil(bytes / AUDIO_FLOOR_BYTES_PER_SECOND));

const DECODE_MS = 60_000;

/** Counts the bytes of a stream without keeping them. */
async function countBytes(stream: ReadableStream<Uint8Array>): Promise<number> {
  let total = 0;
  for await (const chunk of stream) total += chunk.byteLength;
  return total;
}

/** ffmpeg on this server's path (the image has it); without it, every length is the size bound. */
export function createFfmpegAudioLength(
  binary: string | null = Bun.which("ffmpeg"),
  o: { deadlineMs?: number } = {},
): AudioLength {
  return async (audio) => {
    const bound = { seconds: sizeBoundSeconds(audio.byteLength), by: "size" as const };
    if (!binary) return bound;
    const dir = await mkdtemp(join(tmpdir(), "audio-length-"));
    try {
      const path = join(dir, "in");
      await writeFile(path, audio);
      const proc = Bun.spawn(
        [
          binary,
          "-hide_banner",
          "-nostdin",
          "-nostats",
          "-protocol_whitelist",
          "file",
          "-format_whitelist",
          DEMUXERS,
          "-i",
          path,
          "-vn",
          "-sn",
          "-dn",
          // Timestamps rewritten from the sample count before anything reads them: the sender's can't drop or squeeze
          // samples on the way.
          "-af",
          `asetpts=N/SR/TB,aresample=${SAMPLE_RATE}`,
          "-ac",
          "1",
          "-f",
          "s16le",
          "pipe:1",
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      );
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        proc.kill();
      }, o.deadlineMs ?? DECODE_MS);
      const [decodedBytes, err] = await Promise.all([
        countBytes(proc.stdout),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      const read = audioLengthOf(decodedBytes, containerDurationOf(err));
      // A decoding cut short counted only part of the sound: the size bound may say more.
      if (late) return read && read.seconds > bound.seconds ? read : bound;
      return read ?? bound;
    } catch {
      return bound;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
