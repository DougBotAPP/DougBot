import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFfmpeg, MEETING_MEDIA_DEFAULTS } from "@dougbot/adapters";
import { imageSize } from "@dougbot/tokens/images";
import { sniffModelImage } from "./avatars";
import { rasterPicture } from "./live/svg";
import { enableSvgRasterizer } from "./live/svg-raster";

/**
 * Sound and pictures in the only two shapes a meeting's worker takes (docs/adr/doug-0238-meeting-live-assistant.md):
 * 24 kHz mono PCM and JPEGs of at most 1280×720 and 256 KiB. Made by this server's ffmpeg, so the worker's browser
 * never opens a file of the workspace.
 */

export const FRAME = { width: MEETING_MEDIA_DEFAULTS.maxWidth, height: MEETING_MEDIA_DEFAULTS.maxHeight } as const;
/** What surrounds a picture that isn't 16:9: the app's dark ground. */
const GROUND = "0x0B0F0D";
const FIT = `scale=${FRAME.width}:${FRAME.height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${FRAME.width}:${FRAME.height}:(ow-iw)/2:(oh-ih)/2:color=${GROUND}`;
/** ffmpeg's JPEG quality, best first: a picture too heavy for one frame is written again with the next. */
const QUALITIES = [3, 7, 14, 24] as const;
/** The longest one picture or one line's sound may take to convert. */
const STEP_TIMEOUT_MS = 30_000;

export class MeetingMediaError extends Error {
  constructor(
    readonly code: "no_ffmpeg" | "unreadable" | "too_heavy",
    message: string,
  ) {
    super(message);
    this.name = "MeetingMediaError";
  }
}

let found: string | null | undefined;
function ffmpeg(): string {
  found ??= findFfmpeg();
  if (!found) throw new MeetingMediaError("no_ffmpeg", "This server has no ffmpeg to prepare what the call receives.");
  return found;
}

const QUIET = ["-hide_banner", "-loglevel", "error", "-nostdin"];

/** One pass of ffmpeg from bytes to bytes; null when it can't read them. */
async function convert(input: Uint8Array, args: string[], signal?: AbortSignal): Promise<Uint8Array | null> {
  const proc = Bun.spawn([ffmpeg(), "-hide_banner", "-loglevel", "error", "-i", "pipe:0", ...args, "pipe:1"], {
    stdin: new Blob([input as Uint8Array<ArrayBuffer>]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const stop = () => proc.kill();
  const timer = setTimeout(stop, STEP_TIMEOUT_MS);
  signal?.addEventListener("abort", stop);
  try {
    const out = await new Response(proc.stdout).bytes();
    return (await proc.exited) === 0 && out.byteLength > 0 ? out : null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** A recording (the voice engine's MP3) as 24 kHz mono 16-bit PCM. */
export async function toMeetingPcm(audio: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  const pcm = await convert(
    audio,
    ["-vn", "-ac", "1", "-ar", String(MEETING_MEDIA_DEFAULTS.sampleRate), "-f", "s16le"],
    signal,
  );
  if (!pcm) throw new MeetingMediaError("unreadable", "The voice engine's audio couldn't be read.");
  return pcm;
}

/** PCM in the pieces the worker takes, 200 ms each, always whole samples. */
export function pcmChunks(pcm: Uint8Array): Uint8Array[] {
  const size = MEETING_MEDIA_DEFAULTS.pcmChunkBytes;
  const whole = pcm.byteLength - (pcm.byteLength % 2);
  const out: Uint8Array[] = [];
  for (let at = 0; at < whole; at += size) out.push(pcm.subarray(at, Math.min(whole, at + size)));
  return out;
}

const isJpeg = (bytes: Uint8Array) => bytes[0] === 0xff && bytes[1] === 0xd8;

/** Whether the worker takes these bytes as they are. */
export function isMeetingFrame(bytes: Uint8Array): boolean {
  if (!isJpeg(bytes) || bytes.byteLength > MEETING_MEDIA_DEFAULTS.maxFrameBytes) return false;
  const size = imageSize(bytes);
  return Boolean(size && size.width <= FRAME.width && size.height <= FRAME.height);
}

/**
 * Any picture as one frame: whole, centered and at most as heavy as a frame may be. `as_is` lets a JPEG that already
 * fits through untouched (the computer's screen, captured twice a second).
 */
export async function toMeetingFrame(
  picture: Uint8Array,
  options: { asIs?: boolean; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  if (options.asIs && isMeetingFrame(picture)) return picture;
  let bytes = picture;
  if (!sniffModelImage(picture)) {
    // ffmpeg draws no SVG on most builds: it is drawn here first. The rest (HEIC, AVIF, BMP) ffmpeg reads.
    const drawn = await drawSvg(picture);
    if (drawn) bytes = drawn;
  }
  // On Windows/Mac desktop installations without ffmpeg installed, let an already-valid JPEG pass through directly
  // (meeting-bot's virtual screen canvas letterboxes any JPEG cleanly onto 1280×720).
  if (!findFfmpeg() && isMeetingFrame(bytes)) return bytes;
  for (const quality of QUALITIES) {
    const frame = await convert(
      bytes,
      ["-frames:v", "1", "-vf", FIT, "-q:v", String(quality), "-pix_fmt", "yuvj420p", "-f", "mjpeg"],
      options.signal,
    );
    if (!frame) throw new MeetingMediaError("unreadable", "The picture couldn't be read.");
    if (isMeetingFrame(frame)) return frame;
  }
  throw new MeetingMediaError("too_heavy", "The picture is too heavy to show in the call.");
}

let drawer: Promise<boolean> | null = null;
async function drawSvg(bytes: Uint8Array): Promise<Uint8Array | null> {
  const head = new TextDecoder().decode(bytes.subarray(0, 1024)).trimStart();
  if (!/^(<\?xml|<!--|<svg)/i.test(head)) return null;
  const picture = { bytes, contentType: "image/svg+xml" };
  const drawn = await rasterPicture(picture);
  if (drawn) return drawn.bytes;
  // The server turns this on as it starts; a process that didn't gets it the first time it is needed.
  drawer ??= enableSvgRasterizer();
  return (await drawer) ? ((await rasterPicture(picture))?.bytes ?? null) : null;
}

/** An SVG drawn here (`meeting-cards.ts`) as one frame. */
export const svgFrame = (svg: string, signal?: AbortSignal) =>
  toMeetingFrame(new TextEncoder().encode(svg), signal ? { signal } : {});

/** A video being shown: its pictures and its sound, in order, read only as fast as they are taken. */
export interface MeetingVideo {
  frames: AsyncGenerator<Uint8Array>;
  /** Null when its sound isn't sent. */
  sound: AsyncGenerator<Uint8Array> | null;
  close(): Promise<void>;
}

/** Cuts ffmpeg's stream of JPEGs into pictures: a marker inside a picture's data is always escaped, so EOI ends it. */
async function* jpegsOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  let held = Buffer.alloc(0);
  for await (const piece of stream) {
    held = Buffer.concat([held, piece]);
    for (;;) {
      const start = held.indexOf(Buffer.from([0xff, 0xd8]));
      const end = start < 0 ? -1 : held.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
      if (end < 0) break;
      yield new Uint8Array(held.subarray(start, end + 2));
      held = held.subarray(end + 2);
    }
  }
}

async function* pcmOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const size = MEETING_MEDIA_DEFAULTS.pcmChunkBytes;
  let held = Buffer.alloc(0);
  for await (const piece of stream) {
    held = Buffer.concat([held, piece]);
    while (held.length >= size) {
      yield new Uint8Array(held.subarray(0, size));
      held = held.subarray(size);
    }
  }
  const whole = held.length - (held.length % 2);
  if (whole > 0) yield new Uint8Array(held.subarray(0, whole));
}

/**
 * Opens a video to be shown at `fps`, with its sound when asked and there is one. The file is on disk only while it is
 * open: `close` ends ffmpeg and erases it.
 */
export async function openMeetingVideo(
  video: Uint8Array,
  options: { fps: number; audio: boolean; signal?: AbortSignal },
): Promise<MeetingVideo> {
  if (options.signal?.aborted) throw new MeetingMediaError("unreadable", "Video preparation cancelled.");
  const binary = ffmpeg();
  const dir = await mkdtemp(join(tmpdir(), "meeting-video-"));
  const path = join(dir, "video");
  let pictures: ReturnType<typeof Bun.spawn> | null = null;
  let sound: ReturnType<typeof Bun.spawn> | null = null;
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener("abort", onAbort);
    try {
      pictures?.kill();
    } catch {}
    try {
      sound?.kill();
    } catch {}
    await Promise.all([pictures?.exited.catch(() => {}), sound?.exited.catch(() => {})]);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  const onAbort = () => {
    void cleanup();
  };
  try {
    await writeFile(path, video);
    if (options.signal?.aborted) throw new MeetingMediaError("unreadable", "Video preparation cancelled.");
    const spawn = (args: string[]) =>
      Bun.spawn([binary, ...QUIET, "-i", path, ...args, "pipe:1"], { stdout: "pipe", stderr: "ignore" });
    pictures = spawn([
      ...["-an", "-vf", `fps=${options.fps},${FIT}`, "-q:v", "7", "-pix_fmt", "yuvj420p"],
      ...["-threads", "2", "-c:v", "mjpeg", "-f", "image2pipe"],
    ]);
    sound = options.audio
      ? spawn(["-vn", "-ac", "1", "-ar", String(MEETING_MEDIA_DEFAULTS.sampleRate), "-f", "s16le"])
      : null;
    options.signal?.addEventListener("abort", onAbort, { once: true });
    return {
      frames: jpegsOf(pictures.stdout as ReadableStream<Uint8Array>),
      sound: sound ? pcmOf(sound.stdout as ReadableStream<Uint8Array>) : null,
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
