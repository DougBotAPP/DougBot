/**
 * Base64 without `Buffer` (not on the web or the phone) or `atob`/`btoa` (not everywhere on Hermes, and slow on large
 * input): document states and updates travel as base64 text in JSON and in Postgres (ADR 0196 §3, §4), up to the
 * 32 MiB a document may hold, so both directions work in chunks.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const ENCODE = new Uint8Array(64);
const DECODE = new Int16Array(256).fill(-1);
for (let i = 0; i < 64; i++) {
  const code = ALPHABET.charCodeAt(i);
  ENCODE[i] = code;
  DECODE[code] = i;
}
// The URL-safe alphabet reads the same.
DECODE["-".charCodeAt(0)] = 62;
DECODE["_".charCodeAt(0)] = 63;

const PAD = "=".charCodeAt(0);
/** Bytes per chunk: a multiple of 3, so only the last chunk is padded; 8192 characters out per chunk. */
const CHUNK = 6144;

interface BufferLike {
  from(buffer: ArrayBufferLike, byteOffset?: number, length?: number): Uint8Array & { toString(enc: "base64"): string };
  from(text: string, enc: "base64"): Uint8Array;
}

type NativeBase64Uint8Array = Uint8Array & { toBase64?: () => string };
type NativeBase64Constructor = Uint8ArrayConstructor & {
  fromBase64?: (text: string, options?: { alphabet?: "base64" | "base64url" }) => Uint8Array;
};

const nativeToBase64 =
  typeof (Uint8Array.prototype as NativeBase64Uint8Array).toBase64 === "function"
    ? ((Uint8Array.prototype as NativeBase64Uint8Array).toBase64 ?? null)
    : null;
const nativeFromBase64 =
  typeof (Uint8Array as NativeBase64Constructor).fromBase64 === "function"
    ? ((Uint8Array as NativeBase64Constructor).fromBase64 ?? null)
    : null;
const nodeBuffer: BufferLike | null =
  typeof (globalThis as { Buffer?: unknown }).Buffer === "function"
    ? ((globalThis as unknown as { Buffer: BufferLike }).Buffer ?? null)
    : null;

/** Matches canonical standard base64 (used only when length % 4 === 0 on Buffer-only runtimes). */
const CANONICAL_STANDARD_B64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** `bytes` as standard base64 with padding. */
export function toBase64(bytes: Uint8Array): string {
  if (nativeToBase64) return nativeToBase64.call(bytes);
  if (nodeBuffer) return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  const parts: string[] = [];
  const codes = new Uint16Array((CHUNK / 3) * 4);
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, bytes.length);
    let j = 0;
    let i = start;
    for (; i + 2 < end; i += 3) {
      const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
      codes[j++] = ENCODE[(n >> 18) & 63] ?? PAD;
      codes[j++] = ENCODE[(n >> 12) & 63] ?? PAD;
      codes[j++] = ENCODE[(n >> 6) & 63] ?? PAD;
      codes[j++] = ENCODE[n & 63] ?? PAD;
    }
    const left = end - i;
    if (left === 1) {
      const n = (bytes[i] ?? 0) << 16;
      codes[j++] = ENCODE[(n >> 18) & 63] ?? PAD;
      codes[j++] = ENCODE[(n >> 12) & 63] ?? PAD;
      codes[j++] = PAD;
      codes[j++] = PAD;
    } else if (left === 2) {
      const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8);
      codes[j++] = ENCODE[(n >> 18) & 63] ?? PAD;
      codes[j++] = ENCODE[(n >> 12) & 63] ?? PAD;
      codes[j++] = ENCODE[(n >> 6) & 63] ?? PAD;
      codes[j++] = PAD;
    }
    parts.push(String.fromCharCode.apply(null, codes.subarray(0, j) as unknown as number[]));
  }
  return parts.join("");
}

/**
 * The bytes of a base64 text: standard or URL-safe alphabet, padding optional, whitespace ignored. Anything else
 * throws, so a corrupt state is never read as a shorter one.
 */
export function fromBase64(text: string): Uint8Array {
  // ES2025 `Uint8Array.fromBase64` rejects every non-base64 char except U+000C (\f), which our strict decoder
  // refuses; on any syntax mismatch (mixed alphabet, relaxed padding, invalid input), fall through to the pure-JS
  // decoder so valid edge cases decode identically and invalid inputs throw the exact same errors.
  if (nativeFromBase64 && !text.includes("\f")) {
    try {
      return nativeFromBase64(text);
    } catch {
      try {
        return nativeFromBase64(text, { alphabet: "base64url" });
      } catch {
        // Fall through to pure-JS decoder for mixed alphabets, relaxed padding, or strict error messages.
      }
    }
  } else if (!nativeFromBase64 && nodeBuffer && text.length % 4 === 0 && CANONICAL_STANDARD_B64.test(text)) {
    return new Uint8Array(nodeBuffer.from(text, "base64"));
  }
  let length = text.length;
  while (length > 0 && isSpace(text.charCodeAt(length - 1))) length--;
  let padding = 0;
  while (length > 0 && text.charCodeAt(length - 1) === PAD && padding < 2) {
    length--;
    padding++;
    while (length > 0 && isSpace(text.charCodeAt(length - 1))) length--;
  }
  let digits = 0;
  for (let i = 0; i < length; i++) {
    const code = text.charCodeAt(i);
    if (code < 256 && (DECODE[code] ?? -1) >= 0) digits++;
    else if (!isSpace(code)) throw new Error(`Invalid base64 at character ${i}`);
  }
  if (digits % 4 === 1) throw new Error("Invalid base64 length");
  const out = new Uint8Array(Math.floor((digits * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < length; i++) {
    const value = DECODE[text.charCodeAt(i)] ?? -1;
    if (value < 0) continue;
    buffer = ((buffer << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buffer >> bits) & 0xff;
    }
  }
  return out;
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}
