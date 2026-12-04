import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * How long a recording is, measured by this server from its bytes (docs/adr/doug-0135-doug-wallet.md §8.6): what the
 * wallet relay charges a transcription by, never a length the sender states. ffmpeg decodes the sound and says how far
 * it got (`time=`); when it can't decode it, the container's own `Duration:` is read; when neither can be read, a bound
 * from the size at a low bitrate (`AUDIO_FLOOR_BYTES_PER_SECOND`), which never charges less than the sound can hold.
 */
export type AudioLength = (audio: Uint8Array) => Promise<{ seconds: number; by: "decoded" | "container" | "size" }>;

/** 16 kbit/s: below what any voice recording the apps make uses, so a size-based length is an upper bound. */
export const AUDIO_FLOOR_BYTES_PER_SECOND = 2000;

const clock = (h: string, m: string, s: string) => Number(h) * 3600 + Number(m) * 60 + Number(s);

/** The length ffmpeg's output says: the last `time=` it decoded to, else the container's `Duration:`; null: neither. */
export function audioLengthOf(out: string): { seconds: number; by: "decoded" | "container" } | null {
  const times = [...out.matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)];
  const last = times.at(-1);
  if (last) {
    const seconds = clock(last[1] as string, last[2] as string, last[3] as string);
    if (Number.isFinite(seconds) && seconds > 0) return { seconds, by: "decoded" };
  }
  const duration = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(out);
  if (duration) {
    const seconds = clock(duration[1] as string, duration[2] as string, duration[3] as string);
    if (Number.isFinite(seconds) && seconds > 0) return { seconds, by: "container" };
  }
  return null;
}

/** The size-based bound: what the bytes can hold at the floor bitrate, at least a second. */
export const sizeBoundSeconds = (bytes: number) => Math.max(1, Math.ceil(bytes / AUDIO_FLOOR_BYTES_PER_SECOND));

const DECODE_MS = 60_000;

/** ffmpeg on this server's path (the image has it); without it, every length is the size bound. */
export function createFfmpegAudioLength(binary: string | null = Bun.which("ffmpeg")): AudioLength {
  return async (audio) => {
    if (!binary) return { seconds: sizeBoundSeconds(audio.byteLength), by: "size" };
    const dir = await mkdtemp(join(tmpdir(), "audio-length-"));
    try {
      const path = join(dir, "in");
      await writeFile(path, audio);
      const proc = Bun.spawn([binary, "-hide_banner", "-nostdin", "-i", path, "-vn", "-f", "null", "-"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), DECODE_MS);
      const err = await new Response(proc.stderr).text();
      await proc.exited;
      clearTimeout(timer);
      const read = audioLengthOf(err);
      return read ?? { seconds: sizeBoundSeconds(audio.byteLength), by: "size" };
    } catch {
      return { seconds: sizeBoundSeconds(audio.byteLength), by: "size" };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
