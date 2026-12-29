/** Read to the first JPEG frame, or visit all segments when removing metadata, including between progressive scans. */
export function jpegFrame(
  b: Uint8Array,
  visit?: (marker: number, start: number, length: number, from: number) => void,
  throughScans = false,
  maxBytes = b.length,
) {
  const limit = Math.min(maxBytes, b.length);
  if (limit < 2 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let scan = false;
  let scanView: Uint8Array | null = null;
  for (let i = 2; i < limit; ) {
    if (scan) {
      if (!scanView) scanView = limit < b.length ? b.subarray(0, limit) : b;
      i = scanView.indexOf(0xff, i);
    }
    if (i < 0 || i >= limit || b[i] !== 0xff) break;
    const from = i;
    while (i + 1 < limit && b[i + 1] === 0xff) i++;
    if (i + 1 >= limit) break;
    const marker = b[i + 1];
    if (marker === undefined || marker === 0xd9 || (!throughScans && marker === 0xda)) break;
    // Scan data escapes a literal FF as FF 00. TEM, restart markers and SOI carry no length.
    if ((scan && marker === 0) || marker === 1 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (!marker || i + 4 > limit) break;
    const length = ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0);
    if (length < 2) break;
    const end = i + 2 + length;
    // SOF0–SOF15 except DHT, JPG and DAC. A prefix need only contain the first ten bytes of the frame.
    if (!throughScans && marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8 || i + 10 > limit) break;
      const height = ((b[i + 5] ?? 0) << 8) | (b[i + 6] ?? 0);
      const width = ((b[i + 7] ?? 0) << 8) | (b[i + 8] ?? 0);
      return width && height ? { width, height, components: b[i + 9] } : null;
    }
    if (end > limit) break;
    visit?.(marker, i + 4, length - 2, from);
    scan = marker === 0xda;
    i = end;
  }
  return null;
}

export function jpegSize(b: Uint8Array, maxBytes = b.length) {
  const frame = jpegFrame(b, undefined, false, maxBytes);
  return frame ? { width: frame.width, height: frame.height } : null;
}

const JPEG_HEADER_BYTES = 65536;
const JPEG_HEADER_BASE64 = Math.ceil(JPEG_HEADER_BYTES / 3) * 4;

/** The live view only reads a header, whether it got the bytes directly or as base64. */
export function frameJpegSize(picture: string | Uint8Array) {
  if (typeof picture !== "string") return jpegSize(picture, JPEG_HEADER_BYTES);
  try {
    // Chrome normally sends the size within a few hundred bytes. Only longer metadata needs the full budget.
    const short = 1024;
    const size = jpegSize(decode(picture.slice(0, short)));
    if (size || picture.length <= short) return size;
    return jpegSize(decode(picture.slice(0, JPEG_HEADER_BASE64)), JPEG_HEADER_BYTES);
  } catch {
    return null;
  }
}

function decode(base64: string) {
  const bytes = Uint8Array as Uint8ArrayConstructor & { fromBase64?: (s: string) => Uint8Array };
  if (bytes.fromBase64) return bytes.fromBase64(base64);
  const text = atob(base64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

function okDim(width: number, height: number): { width: number; height: number } | null {
  return width > 0 && height > 0 && width <= 100_000 && height <= 100_000 ? { width, height } : null;
}

/**
 * A picture's width and height from its first bytes (PNG, JPEG, GIF, WebP), so a conversation draws it in its own
 * proportions before it loads (`FileContent.width`/`height`). Null for anything else or a header it can't read.
 */
export function imageSize(
  bytes: Uint8Array,
  type?: "image/jpeg" | "image/png" | "image/gif" | "image/webp",
): { width: number; height: number } | null {
  const b = bytes;
  const len = b.length;
  // PNG: signature (`\x89PNG`) then `IHDR` chunk.
  if (
    (!type || type === "image/png") &&
    len >= 24 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[12] === 0x49 &&
    b[13] === 0x48 &&
    b[14] === 0x44 &&
    b[15] === 0x52
  ) {
    const w =
      (((b[16] as number) << 24) | ((b[17] as number) << 16) | ((b[18] as number) << 8) | (b[19] as number)) >>> 0;
    const h =
      (((b[20] as number) << 24) | ((b[21] as number) << 16) | ((b[22] as number) << 8) | (b[23] as number)) >>> 0;
    return okDim(w, h);
  }
  // GIF87a / GIF89a: logical screen (`GIF8`).
  if (
    (!type || type === "image/gif") &&
    len >= 10 &&
    b[0] === 0x47 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x38
  ) {
    return okDim((b[6] as number) | ((b[7] as number) << 8), (b[8] as number) | ((b[9] as number) << 8));
  }
  // WebP (`RIFF....WEBP`): lossy (`VP8 `), lossless (`VP8L`) or extended (`VP8X`).
  if (
    (!type || type === "image/webp") &&
    len >= 30 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    if (b[12] === 0x56 && b[13] === 0x50 && b[14] === 0x38) {
      const kind = b[15];
      if (kind === 0x20) {
        return okDim(
          ((b[26] as number) | ((b[27] as number) << 8)) & 0x3fff,
          ((b[28] as number) | ((b[29] as number) << 8)) & 0x3fff,
        );
      }
      if (kind === 0x4c) {
        const v = (b[21] as number) | ((b[22] as number) << 8) | ((b[23] as number) << 16) | ((b[24] as number) << 24);
        return okDim((v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1);
      }
      if (kind === 0x58) {
        return okDim(
          ((b[24] as number) | ((b[25] as number) << 8) | ((b[26] as number) << 16)) + 1,
          ((b[27] as number) | ((b[28] as number) << 8) | ((b[29] as number) << 16)) + 1,
        );
      }
    }
    return null;
  }
  return !type || type === "image/jpeg" ? jpegSize(b) : null;
}
