import { type BrowserFrameMetadata, isBrowserDevice } from "./live";

/**
 * A live view frame as bytes, as the frame socket brings it (ADR 0040 §7.1): a version byte (1), the header's length
 * (4 bytes, big endian), the header as UTF-8 JSON (`{seq, metadata}`), then the JPEG. The server writes it with
 * `encodeBrowserFrame` (`packages/adapters/src/machine-protocol.ts`); this is the apps' own reading of that layout,
 * so the client depends on no server package.
 */
export interface BrowserFrameBytes {
  seq: number;
  metadata: BrowserFrameMetadata;
  /** The JPEG, a view into the bytes received (no copy), over an `ArrayBuffer` so it is a `Blob` part as it is. */
  jpeg: Uint8Array<ArrayBuffer>;
}

const VERSION = 1;
const HEADER_MAX = 16 * 1024;
const UTF8 = new TextDecoder();

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_CODES = new Uint8Array(64);
for (let i = 0; i < 64; i++) B64_CODES[i] = B64_ALPHABET.charCodeAt(i);
/** 256-entry LUTs mapping a byte to its high-6-bit and low-6-bit base64 ASCII codes for older JS engines. */
const B64_HI = new Uint8Array(256);
const B64_LO = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  B64_HI[i] = B64_CODES[i >> 2] as number;
  B64_LO[i] = B64_CODES[i & 63] as number;
}
const B64_PAD = 61;

type Base64Bytes = Uint8Array & { toBase64?: () => string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A frame socket's binary message, checked; null when it isn't a frame. */
export function decodeBrowserFrameBytes(data: ArrayBuffer | Uint8Array<ArrayBuffer>): BrowserFrameBytes | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 6 || bytes[0] !== VERSION) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1);
  if (length > HEADER_MAX || 5 + length >= bytes.byteLength) return null;
  let head: unknown;
  try {
    head = JSON.parse(UTF8.decode(bytes.subarray(5, 5 + length)));
  } catch {
    return null;
  }
  if (!isObject(head) || !num(head.seq) || !isObject(head.metadata)) return null;
  const m = head.metadata;
  if (!num(m.deviceWidth) || !num(m.deviceHeight)) return null;
  return {
    seq: head.seq,
    metadata: {
      deviceWidth: m.deviceWidth,
      deviceHeight: m.deviceHeight,
      ...(num(m.pageScaleFactor) ? { pageScaleFactor: m.pageScaleFactor } : {}),
      ...(num(m.capturedAt) ? { capturedAt: m.capturedAt } : {}),
      ...(typeof m.url === "string" ? { url: m.url } : {}),
      ...(typeof m.title === "string" && m.title ? { title: m.title } : {}),
      ...(isBrowserDevice(m.emulated) ? { emulated: m.emulated } : {}),
    },
    jpeg: bytes.subarray(5 + length),
  };
}

/**
 * Bytes as standard base64: uses native ES2025 `Uint8Array.prototype.toBase64()` when available, falling back to a
 * 256-entry ASCII lookup table decoded through `TextDecoder` on older engines.
 */
function base64Of(bytes: Uint8Array): string {
  const native = (bytes as Base64Bytes).toBase64;
  if (typeof native === "function") return native.call(bytes);
  const n = bytes.byteLength;
  if (n === 0) return "";
  const out = new Uint8Array(Math.ceil(n / 3) * 4);
  const full = n - (n % 3);
  let j = 0;
  for (let i = 0; i < full; i += 3) {
    const a = bytes[i] as number;
    const b = bytes[i + 1] as number;
    const c = bytes[i + 2] as number;
    out[j++] = B64_HI[a] as number;
    out[j++] = B64_CODES[((a & 3) << 4) | (b >> 4)] as number;
    out[j++] = B64_CODES[((b & 15) << 2) | (c >> 6)] as number;
    out[j++] = B64_LO[c] as number;
  }
  const rem = n - full;
  if (rem === 1) {
    const a = bytes[full] as number;
    out[j++] = B64_HI[a] as number;
    out[j++] = B64_CODES[(a & 3) << 4] as number;
    out[j++] = B64_PAD;
    out[j++] = B64_PAD;
  } else if (rem === 2) {
    const a = bytes[full] as number;
    const b = bytes[full + 1] as number;
    out[j++] = B64_HI[a] as number;
    out[j++] = B64_CODES[((a & 3) << 4) | (b >> 4)] as number;
    out[j++] = B64_CODES[(b & 15) << 2] as number;
    out[j++] = B64_PAD;
  }
  return UTF8.decode(out);
}

const dataUrls = new WeakMap<object, string | null>();

/**
 * A frame's picture as a `data:` URL, whichever way it came (an image view that only takes addresses), made once per
 * frame however often a screen draws it.
 */
export function browserFrameDataUrl(frame: { data?: string; jpeg?: Uint8Array }): string | null {
  const known = dataUrls.get(frame);
  if (known !== undefined) return known;
  const base64 = frame.data ?? (frame.jpeg ? base64Of(frame.jpeg) : null);
  const url = base64 ? `data:image/jpeg;base64,${base64}` : null;
  dataUrls.set(frame, url);
  return url;
}
