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
  for (let i = 2; i < limit; ) {
    if (scan) i = b.indexOf(0xff, i);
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

/**
 * A picture's width and height from its first bytes (PNG, JPEG, GIF, WebP), so a conversation draws it in its own
 * proportions before it loads (`FileContent.width`/`height`). Null for anything else or a header it can't read.
 */
export function imageSize(
  bytes: Uint8Array,
  type?: "image/jpeg" | "image/png" | "image/gif" | "image/webp",
): { width: number; height: number } | null {
  const b = bytes;
  const at = (i: number) => b[i] ?? 0;
  const le16 = (i: number) => at(i) | (at(i + 1) << 8);
  const be32 = (i: number) => ((at(i) << 24) | (at(i + 1) << 16) | (at(i + 2) << 8) | at(i + 3)) >>> 0;
  const ascii = (i: number, s: string) => [...s].every((c, k) => at(i + k) === c.charCodeAt(0));
  const ok = (width: number, height: number) =>
    width > 0 && height > 0 && width <= 100_000 && height <= 100_000 ? { width, height } : null;
  // PNG: the signature, then the IHDR chunk.
  if ((!type || type === "image/png") && b.length >= 24 && at(0) === 0x89 && ascii(1, "PNG") && ascii(12, "IHDR"))
    return ok(be32(16), be32(20));
  // GIF87a / GIF89a: the logical screen.
  if ((!type || type === "image/gif") && b.length >= 10 && ascii(0, "GIF8")) return ok(le16(6), le16(8));
  // WebP: lossy (VP8), lossless (VP8L) or extended (VP8X).
  if ((!type || type === "image/webp") && b.length >= 30 && ascii(0, "RIFF") && ascii(8, "WEBP")) {
    if (ascii(12, "VP8 ")) return ok(le16(26) & 0x3fff, le16(28) & 0x3fff);
    if (ascii(12, "VP8L")) {
      const v = at(21) | (at(22) << 8) | (at(23) << 16) | (at(24) << 24);
      return ok((v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1);
    }
    if (ascii(12, "VP8X"))
      return ok((at(24) | (at(25) << 8) | (at(26) << 16)) + 1, (at(27) | (at(28) << 8) | (at(29) << 16)) + 1);
    return null;
  }
  return !type || type === "image/jpeg" ? jpegSize(b) : null;
}
