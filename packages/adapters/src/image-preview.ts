import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFfmpeg } from "./ffmpeg";

/**
 * A light copy of a picture, for a design review's slides and thumbnails (docs/adr/doug-0010-design-review.md):
 * scaled down to at most `width` pixels wide (never enlarged) and encoded as WebP (or JPEG if this ffmpeg build lacks
 * `libwebp`). The original stays untouched for zoom and download.
 */
export type ImagePreview = (
  bytes: Uint8Array,
  options: { width: number },
) => Promise<{ body: Uint8Array; contentType: string } | null>;

/** One ffmpeg preview call's longest wait: a still picture takes a fraction of a second. */
const PREVIEW_TIMEOUT_MS = 30_000;

/** ffmpeg's arguments for a WebP preview of `input` scaled down to at most `width` pixels wide. */
export function imagePreviewArgs(input: string, output: string, width: number): string[] {
  const w = Math.max(1, Math.round(width));
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    input,
    "-frames:v",
    "1",
    "-vf",
    `scale='min(${w},iw)':-2`,
    "-c:v",
    "libwebp",
    "-quality",
    "82",
    "-threads",
    "2",
    output,
  ];
}

/** ffmpeg's fallback arguments for a JPEG preview when `libwebp` is unavailable. */
export function imagePreviewJpegArgs(input: string, output: string, width: number): string[] {
  const w = Math.max(1, Math.round(width));
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    input,
    "-frames:v",
    "1",
    "-vf",
    `scale='min(${w},iw)':-2`,
    "-q:v",
    "4",
    "-f",
    "mjpeg",
    "-threads",
    "2",
    output,
  ];
}

async function runFfmpeg(binary: string, args: string[]): Promise<number> {
  const proc = Bun.spawn([binary, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), PREVIEW_TIMEOUT_MS);
  return proc.exited.finally(() => clearTimeout(timer));
}

const readOrNull = (path: string) =>
  readFile(path).then(
    (b) => (b.byteLength > 0 ? new Uint8Array(b) : null),
    () => null,
  );

/** Maximum input canvas allowed into native in-process decoding (matching `picture.ts`). */
const MAX_PREVIEW_PIXELS = 50_000_000;

const isJpegBytes = (bytes: Uint8Array) =>
  bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

/**
 * In-process preview via Bun's native `Bun.Image`: zero temp disk I/O and zero subprocess spawn (~8-30x faster than
 * ffmpeg). Encodes opaque JPEGs as JPEG and PNG/WebP as WebP (preserving alpha). Returns null on unsupported formats
 * so the caller can fall back to ffmpeg.
 */
async function nativeImagePreview(
  bytes: Uint8Array,
  width: number,
): Promise<{ body: Uint8Array; contentType: string } | null> {
  if (typeof Bun === "undefined" || !("Image" in Bun)) return null;
  const w = Math.max(1, Math.round(width));
  try {
    const resized = new Bun.Image(bytes, { maxPixels: MAX_PREVIEW_PIXELS }).resize(w, undefined, {
      fit: "inside",
      withoutEnlargement: true,
    });
    const jpeg = isJpegBytes(bytes);
    const body = jpeg ? await resized.jpeg({ quality: 82 }).bytes() : await resized.webp({ quality: 82 }).bytes();
    if (body.byteLength === 0) return null;
    return { body, contentType: jpeg ? "image/jpeg" : "image/webp" };
  } catch {
    return null;
  }
}

/**
 * Native `Bun.Image` in-process preview with `ffmpeg` fallback for exotic formats (HEIC/TIFF/AVIF), or null when
 * neither is available.
 */
export function createFfmpegImagePreview(binary = findFfmpeg()): ImagePreview | null {
  const hasNative = typeof Bun !== "undefined" && "Image" in Bun;
  if (!binary && !hasNative) return null;
  return async (bytes, { width }) => {
    const fast = await nativeImagePreview(bytes, width);
    if (fast) return fast;
    if (!binary) return null;
    const dir = await mkdtemp(join(tmpdir(), "img-preview-"));
    try {
      const input = join(dir, "in");
      await writeFile(input, bytes);
      const webp = join(dir, "out.webp");
      if ((await runFfmpeg(binary, imagePreviewArgs(input, webp, width))) === 0) {
        const body = await readOrNull(webp);
        if (body) return { body, contentType: "image/webp" };
      }
      const jpg = join(dir, "out.jpg");
      if ((await runFfmpeg(binary, imagePreviewJpegArgs(input, jpg, width))) === 0) {
        const body = await readOrNull(jpg);
        if (body) return { body, contentType: "image/jpeg" };
      }
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
