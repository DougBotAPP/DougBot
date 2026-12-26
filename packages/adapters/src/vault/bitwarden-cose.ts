/**
 * COSE, CBOR, and V2 symmetric encryption primitives for Bitwarden (ADR 0144).
 *
 * Implements the exact wire formats from Bitwarden's open-source `bitwarden-crypto` crate:
 * - RFC 8949 CBOR (canonical encoding, bounded decoding).
 * - RFC 9052 `COSE_Key` and `COSE_Encrypt0` (including `Enc_structure` AAD).
 * - RFC 9679 COSE Key Thumbprint (used to derive the 16-byte key ID of V1 AES-256-CBC-HMAC keys).
 * - C2SP XAES-256-GCM (`alg = -70010`), XChaCha20-Poly1305 (`alg = -70000`), AES-256-GCM (`alg = 3`),
 *   and Bitwarden's AES-256-CBC-HMAC-SHA256-AEAD (`alg = -70011`).
 * - Bitwarden's `DataEnvelope` (`SafeObjectNamespace = 2`, `DataEnvelopeNamespace.VaultItem = 1`).
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

export type CoseFailure = "mac" | "format" | "padding" | "unsupported";

export class BitwardenCoseError extends Error {
  constructor(readonly reason: CoseFailure) {
    super(`Bitwarden COSE: ${reason}`);
    this.name = "BitwardenCoseError";
  }
}

// ---- COSE / Bitwarden wire constants -------------------------------------------------------------------------

export const COSE_TAG_ENCRYPT0 = 16;

export const COSE_KTY_SYMMETRIC = 4;
export const COSE_KEY_KTY = 1;
export const COSE_KEY_KID = 2;
export const COSE_KEY_ALG = 3;
export const COSE_KEY_OPS = 4;
export const COSE_KEY_K = -1;

export const COSE_KEY_OP_ENCRYPT = 3;
export const COSE_KEY_OP_DECRYPT = 4;
export const COSE_KEY_OP_WRAP_KEY = 5;
export const COSE_KEY_OP_UNWRAP_KEY = 6;

export const COSE_HEADER_ALG = 1;
export const COSE_HEADER_CONTENT_TYPE = 3;
export const COSE_HEADER_KID = 4;
export const COSE_HEADER_IV = 5;

export const COSE_ALG_A256GCM = 3;
export const COSE_ALG_XCHACHA20_POLY1305 = -70000;
export const COSE_ALG_XAES_256_GCM = -70010;
export const COSE_ALG_AES_256_CBC_HMAC_SHA256_AEAD = -70011;

export const COSE_SAFE_CONTENT_NAMESPACE = -80001;
export const COSE_SAFE_OBJECT_NAMESPACE = -80002;
export const SAFE_OBJECT_DATA_ENVELOPE = 2;
export const DATA_ENVELOPE_VAULT_ITEM = 1;

export const CONTENT_TYPE_PADDED_UTF8 = "application/x.bitwarden.utf8-padded";
export const CONTENT_TYPE_PADDED_CBOR = "application/x.bitwarden.cbor-padded";
export const CONTENT_TYPE_LEGACY_KEY = "application/x.bitwarden.legacy-key";
export const COAP_OCTET_STREAM = 42;
export const COAP_CBOR = 60;
export const COAP_COSE_KEY = 101;
export const COAP_PKCS8 = 284;

export const KEY_ID_BYTES = 16;
const TEXT_PAD_BLOCK_SIZE = 32;
const DATA_ENVELOPE_PADDING_SIZE = 64;
const LEGACY_KEY_MIN_COSE_LEN = 65;

const AES_CBC_AEAD_DOMAIN = new TextEncoder().encode("bitwarden.aes256-cbc-hmac-sha256-aead.v1");
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type CoseKeyAlgorithm = "xaes256-gcm" | "xchacha20-poly1305" | "aes256-gcm";

export interface CoseKeyData {
  alg: CoseKeyAlgorithm;
  encKey: Uint8Array;
  keyId: Uint8Array;
  ops?: number[];
}

export type CoseContentType = "utf8" | "cbor-padded" | "legacy-key" | "cose-key" | "octet-stream" | "cbor" | "pkcs8";

// ---- Minimal strict CBOR codec (RFC 8949) --------------------------------------------------------------------

export type CborKey = number | string;
export interface CborTag {
  readonly __cborTag: true;
  readonly tag: number;
  readonly value: CborValue;
}
export type CborValue = number | string | Uint8Array | boolean | null | CborValue[] | Map<CborKey, CborValue> | CborTag;

const MAX_CBOR_DEPTH = 32;
const MAX_CBOR_ITEMS = 10_000;

export function isCborTag(value: unknown): value is CborTag {
  return !!value && typeof value === "object" && "__cborTag" in value && (value as CborTag).__cborTag === true;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function encodeHead(major: number, value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new BitwardenCoseError("format");
  }
  const hi = major << 5;
  if (value < 24) return new Uint8Array([hi | value]);
  if (value <= 0xff) return new Uint8Array([hi | 24, value]);
  if (value <= 0xffff) return new Uint8Array([hi | 25, (value >>> 8) & 0xff, value & 0xff]);
  if (value <= 0xffffffff) {
    return new Uint8Array([hi | 26, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
  }
  const buf = new Uint8Array(9);
  buf[0] = hi | 27;
  const view = new DataView(buf.buffer);
  view.setBigUint64(1, BigInt(value), false);
  return buf;
}

/** Deterministic RFC 8949 §4.2.1 CBOR encoding. */
export function encodeCbor(value: CborValue): Uint8Array {
  if (value === null) return new Uint8Array([0xf6]);
  if (value === false) return new Uint8Array([0xf4]);
  if (value === true) return new Uint8Array([0xf5]);
  if (typeof value === "number") {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value)) throw new BitwardenCoseError("format");
    return value >= 0 ? encodeHead(0, value) : encodeHead(1, -1 - value);
  }
  if (typeof value === "string") {
    const bytes = utf8Encoder.encode(value);
    return concatBytes([encodeHead(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) {
    return concatBytes([encodeHead(2, value.length), value]);
  }
  if (Array.isArray(value)) {
    const parts: Uint8Array[] = [encodeHead(4, value.length)];
    for (const item of value) parts.push(encodeCbor(item));
    return concatBytes(parts);
  }
  if (value instanceof Map) {
    // RFC 8949 §4.2.1: map keys sorted by bytewise lexicographic order of their encoded CBOR bytes.
    const entries: [Uint8Array, Uint8Array][] = [];
    for (const [k, v] of value.entries()) entries.push([encodeCbor(k), encodeCbor(v)]);
    entries.sort((a, b) => compareBytes(a[0], b[0]));
    const parts: Uint8Array[] = [encodeHead(5, entries.length)];
    for (const [kb, vb] of entries) {
      parts.push(kb, vb);
    }
    return concatBytes(parts);
  }
  if (isCborTag(value)) {
    return concatBytes([encodeHead(6, value.tag), encodeCbor(value.value)]);
  }
  throw new BitwardenCoseError("format");
}

/** Decodes a single CBOR item and requires the entire input buffer to be consumed. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const readByte = (): number => {
    const byte = bytes[offset];
    if (byte === undefined) throw new BitwardenCoseError("format");
    offset++;
    return byte;
  };

  const readArg = (ai: number): number => {
    if (ai < 24) return ai;
    if (ai === 24) return readByte();
    if (ai === 25) {
      if (offset + 2 > bytes.length) throw new BitwardenCoseError("format");
      const v = view.getUint16(offset, false);
      offset += 2;
      return v;
    }
    if (ai === 26) {
      if (offset + 4 > bytes.length) throw new BitwardenCoseError("format");
      const v = view.getUint32(offset, false);
      offset += 4;
      return v;
    }
    if (ai === 27) {
      if (offset + 8 > bytes.length) throw new BitwardenCoseError("format");
      const big = view.getBigUint64(offset, false);
      offset += 8;
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new BitwardenCoseError("format");
      return Number(big);
    }
    throw new BitwardenCoseError("format");
  };

  const readSlice = (len: number): Uint8Array => {
    if (len < 0 || offset + len > bytes.length) throw new BitwardenCoseError("format");
    const slice = bytes.slice(offset, offset + len);
    offset += len;
    return slice;
  };

  const readValue = (depth: number): CborValue => {
    if (depth > MAX_CBOR_DEPTH) throw new BitwardenCoseError("format");
    const head = readByte();
    const major = head >>> 5;
    const ai = head & 0x1f;

    if (major === 0) return readArg(ai);
    if (major === 1) return -1 - readArg(ai);

    if (major === 2) {
      if (ai === 31) {
        const chunks: Uint8Array[] = [];
        while (true) {
          if (offset >= bytes.length) throw new BitwardenCoseError("format");
          if (bytes[offset] === 0xff) {
            offset++;
            return concatBytes(chunks);
          }
          const chunk = readValue(depth + 1);
          if (!(chunk instanceof Uint8Array)) throw new BitwardenCoseError("format");
          chunks.push(chunk);
        }
      }
      return readSlice(readArg(ai));
    }

    if (major === 3) {
      if (ai === 31) {
        let out = "";
        while (true) {
          if (offset >= bytes.length) throw new BitwardenCoseError("format");
          if (bytes[offset] === 0xff) {
            offset++;
            return out;
          }
          const chunk = readValue(depth + 1);
          if (typeof chunk !== "string") throw new BitwardenCoseError("format");
          out += chunk;
        }
      }
      const raw = readSlice(readArg(ai));
      try {
        return utf8Decoder.decode(raw);
      } catch {
        throw new BitwardenCoseError("format");
      }
    }

    if (major === 4) {
      const items: CborValue[] = [];
      if (ai === 31) {
        while (true) {
          if (offset >= bytes.length) throw new BitwardenCoseError("format");
          if (bytes[offset] === 0xff) {
            offset++;
            return items;
          }
          if (items.length >= MAX_CBOR_ITEMS) throw new BitwardenCoseError("format");
          items.push(readValue(depth + 1));
        }
      }
      const len = readArg(ai);
      if (len > MAX_CBOR_ITEMS || len > bytes.length - offset) throw new BitwardenCoseError("format");
      for (let i = 0; i < len; i++) items.push(readValue(depth + 1));
      return items;
    }

    if (major === 5) {
      const map = new Map<CborKey, CborValue>();
      if (ai === 31) {
        while (true) {
          if (offset >= bytes.length) throw new BitwardenCoseError("format");
          if (bytes[offset] === 0xff) {
            offset++;
            return map;
          }
          if (map.size >= MAX_CBOR_ITEMS) throw new BitwardenCoseError("format");
          const k = readValue(depth + 1);
          if (typeof k !== "number" && typeof k !== "string") throw new BitwardenCoseError("format");
          map.set(k, readValue(depth + 1));
        }
      }
      const len = readArg(ai);
      if (len > MAX_CBOR_ITEMS || len * 2 > bytes.length - offset) throw new BitwardenCoseError("format");
      for (let i = 0; i < len; i++) {
        const k = readValue(depth + 1);
        if (typeof k !== "number" && typeof k !== "string") throw new BitwardenCoseError("format");
        map.set(k, readValue(depth + 1));
      }
      return map;
    }

    if (major === 6) {
      const tag = readArg(ai);
      return { __cborTag: true, tag, value: readValue(depth + 1) };
    }

    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22 || ai === 23) return null;
      if (ai === 26) {
        if (offset + 4 > bytes.length) throw new BitwardenCoseError("format");
        const v = view.getFloat32(offset, false);
        offset += 4;
        return v;
      }
      if (ai === 27) {
        if (offset + 8 > bytes.length) throw new BitwardenCoseError("format");
        const v = view.getFloat64(offset, false);
        offset += 8;
        return v;
      }
      throw new BitwardenCoseError("format");
    }

    throw new BitwardenCoseError("format");
  };

  const result = readValue(0);
  if (offset !== bytes.length) throw new BitwardenCoseError("format");
  return result;
}

// ---- Bitwarden PKCS7-like padding ----------------------------------------------------------------------------

/**
 * Pads `bytes` to at least `minLength` (and at least 1 byte of padding, at most 255).
 * Matches `bitwarden_crypto::keys::utils::pad_bytes`.
 */
export function padBytes(bytes: Uint8Array, minLength: number): Uint8Array {
  const padLen = Math.max(1, minLength - bytes.length);
  if (padLen > 255) throw new BitwardenCoseError("padding");
  const out = new Uint8Array(bytes.length + padLen);
  out.set(bytes, 0);
  out.fill(padLen, bytes.length);
  return out;
}

/**
 * Unpads bytes padded by `padBytes`.
 * Matches `bitwarden_crypto::keys::utils::unpad_bytes`.
 */
export function unpadBytes(padded: Uint8Array): Uint8Array {
  const padLen = padded[padded.length - 1];
  if (padLen === undefined || padLen === 0 || padLen > padded.length) throw new BitwardenCoseError("padding");
  return padded.slice(0, padded.length - padLen);
}

// ---- AEAD primitives -----------------------------------------------------------------------------------------

const ZERO_BLOCK = new Uint8Array(16);
const xaesK1Cache = new WeakMap<Uint8Array, Uint8Array>();

/** RFC 4493 CMAC subkey K1 = mulX(AES-256-ECB(key, 0^16)), cached per key instance. */
function xaesK1(key: Uint8Array): Uint8Array {
  const cached = xaesK1Cache.get(key);
  if (cached) return cached;
  const cipher = createCipheriv("aes-256-ecb", key, null);
  cipher.setAutoPadding(false);
  const l = cipher.update(ZERO_BLOCK);
  cipher.final();
  const k1 = new Uint8Array(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    const b = l[i] as number;
    k1[i] = ((b << 1) | carry) & 0xff;
    carry = b >>> 7;
  }
  k1[15] = (k1[15] as number) ^ (carry * 0x87);
  xaesK1Cache.set(key, k1);
  return k1;
}

/**
 * C2SP XAES-256-GCM (https://c2sp.org/XAES-256-GCM): derives a 256-bit AES-GCM subkey using
 * 1-block CMAC-AES256 (`AES-256-ECB(key, M1 ^ K1) || AES-256-ECB(key, M2 ^ K1)`) over the first
 * 96 bits of the 192-bit nonce, then runs AES-256-GCM with the last 96 bits.
 */
function deriveXaesKey(key: Uint8Array, noncePrefix: Uint8Array): Uint8Array {
  const k1 = xaesK1(key);
  const blocks = new Uint8Array(32);
  blocks[0] = 0x00 ^ (k1[0] as number);
  blocks[1] = 0x01 ^ (k1[1] as number);
  blocks[2] = 0x58 ^ (k1[2] as number); // 'X'
  blocks[3] = 0x00 ^ (k1[3] as number);
  blocks[16] = 0x00 ^ (k1[0] as number);
  blocks[17] = 0x02 ^ (k1[1] as number);
  blocks[18] = 0x58 ^ (k1[2] as number); // 'X'
  blocks[19] = 0x00 ^ (k1[3] as number);
  for (let i = 0; i < 12; i++) {
    const x = (noncePrefix[i] as number) ^ (k1[i + 4] as number);
    blocks[4 + i] = x;
    blocks[20 + i] = x;
  }
  const cipher = createCipheriv("aes-256-ecb", key, null);
  cipher.setAutoPadding(false);
  const derived = cipher.update(blocks);
  cipher.final();
  blocks.fill(0);
  const out = new Uint8Array(derived.byteLength);
  out.set(derived);
  derived.fill(0);
  return out;
}

function aes256GcmEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
  if (key.length !== 32 || iv.length !== 12) throw new BitwardenCoseError("format");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad.byteLength > 0) cipher.setAAD(aad);
  const ct = cipher.update(plaintext);
  const fin = cipher.final();
  const tag = cipher.getAuthTag();
  const out = new Uint8Array(ct.byteLength + fin.byteLength + tag.byteLength);
  out.set(ct, 0);
  if (fin.byteLength > 0) out.set(fin, ct.byteLength);
  out.set(tag, ct.byteLength + fin.byteLength);
  return out;
}

function aes256GcmDecrypt(key: Uint8Array, iv: Uint8Array, ciphertextWithTag: Uint8Array, aad: Uint8Array): Uint8Array {
  if (key.length !== 32 || iv.length !== 12) throw new BitwardenCoseError("format");
  if (ciphertextWithTag.byteLength < 16) throw new BitwardenCoseError("mac");
  const ctLen = ciphertextWithTag.byteLength - 16;
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad.byteLength > 0) decipher.setAAD(aad);
  decipher.setAuthTag(ciphertextWithTag.subarray(ctLen));
  const pt = decipher.update(ciphertextWithTag.subarray(0, ctLen));
  const fin = decipher.final();
  const out = new Uint8Array(pt.byteLength + fin.byteLength);
  out.set(pt, 0);
  if (fin.byteLength > 0) out.set(fin, pt.byteLength);
  return out;
}

export function xaes256GcmEncrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  if (key.length !== 32 || nonce.length !== 24) throw new BitwardenCoseError("format");
  const derived = deriveXaesKey(key, nonce.subarray(0, 12));
  try {
    return aes256GcmEncrypt(derived, nonce.subarray(12, 24), plaintext, aad);
  } finally {
    derived.fill(0);
  }
}

export function xaes256GcmDecrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  if (key.length !== 32 || nonce.length !== 24) throw new BitwardenCoseError("format");
  const derived = deriveXaesKey(key, nonce.subarray(0, 12));
  try {
    return aes256GcmDecrypt(derived, nonce.subarray(12, 24), ciphertext, aad);
  } catch {
    throw new BitwardenCoseError("mac");
  } finally {
    derived.fill(0);
  }
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function uint64Be(value: number): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt(value), false);
  return buf;
}

/**
 * Bitwarden's AES-256-CBC-HMAC-SHA256-AEAD (`alg = -70011`):
 * MAC = HMAC-SHA256(macKey, DOMAIN || iv || u64be(ct.len) || ct || u64be(aad.len) || aad), appended to `ct`.
 */
export function aes256CbcHmacAeadDecrypt(
  encKey: Uint8Array,
  macKey: Uint8Array,
  iv: Uint8Array,
  ciphertextWithMac: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  if (encKey.length !== 32 || macKey.length !== 32 || iv.length !== 16) throw new BitwardenCoseError("format");
  if (ciphertextWithMac.length < 32 + 16) throw new BitwardenCoseError("mac");
  const ct = ciphertextWithMac.subarray(0, ciphertextWithMac.length - 32);
  const receivedMac = ciphertextWithMac.subarray(ciphertextWithMac.length - 32);
  if (ct.length === 0 || ct.length % 16 !== 0) throw new BitwardenCoseError("mac");
  const expectedMac = createHmac("sha256", macKey)
    .update(AES_CBC_AEAD_DOMAIN)
    .update(iv)
    .update(uint64Be(ct.length))
    .update(ct)
    .update(uint64Be(aad.length))
    .update(aad)
    .digest();
  if (!constantTimeEqualBytes(expectedMac, receivedMac)) throw new BitwardenCoseError("mac");
  try {
    const decipher = createDecipheriv("aes-256-cbc", encKey, iv);
    const p1 = decipher.update(ct);
    const p2 = decipher.final();
    const out = new Uint8Array(p1.byteLength + p2.byteLength);
    out.set(p1, 0);
    if (p2.byteLength > 0) out.set(p2, p1.byteLength);
    return out;
  } catch {
    throw new BitwardenCoseError("mac");
  }
}

const cbcKeyIdCache = new WeakMap<Uint8Array, WeakMap<Uint8Array, Uint8Array>>();

function aes256CbcHmacKeyIdRef(encKey: Uint8Array, macKey: Uint8Array): Uint8Array {
  let byMac = cbcKeyIdCache.get(encKey);
  const cached = byMac?.get(macKey);
  if (cached) return cached;
  const map = new Map<CborKey, CborValue>([
    [COSE_KEY_KTY, COSE_KTY_SYMMETRIC],
    [COSE_KEY_K, concatBytes([encKey, macKey])],
  ]);
  const digest = createHash("sha256").update(encodeCbor(map)).digest();
  const keyId = new Uint8Array(KEY_ID_BYTES);
  keyId.set(digest.subarray(0, KEY_ID_BYTES));
  if (!byMac) {
    byMac = new WeakMap();
    cbcKeyIdCache.set(encKey, byMac);
  }
  byMac.set(macKey, keyId);
  return keyId;
}

/**
 * RFC 9679 COSE Key Thumbprint (first 16 bytes) for a V1 64-byte AES-256-CBC-HMAC key,
 * matching `Aes256CbcHmacKey::key_id` in `bitwarden-crypto`.
 */
export function aes256CbcHmacKeyId(encKey: Uint8Array, macKey: Uint8Array): Uint8Array {
  return aes256CbcHmacKeyIdRef(encKey, macKey).slice();
}

// ---- COSE_Key encode / decode --------------------------------------------------------------------------------

function algIdOf(alg: CoseKeyAlgorithm): number {
  if (alg === "xaes256-gcm") return COSE_ALG_XAES_256_GCM;
  if (alg === "xchacha20-poly1305") return COSE_ALG_XCHACHA20_POLY1305;
  return COSE_ALG_A256GCM;
}

/** Encodes a symmetric COSE key to CBOR bytes. */
export function encodeCoseKey(key: CoseKeyData): Uint8Array {
  if (key.encKey.length !== 32 || key.keyId.length !== KEY_ID_BYTES) throw new BitwardenCoseError("format");
  const ops = key.ops ?? [COSE_KEY_OP_ENCRYPT, COSE_KEY_OP_DECRYPT, COSE_KEY_OP_WRAP_KEY, COSE_KEY_OP_UNWRAP_KEY];
  const map = new Map<CborKey, CborValue>([
    [COSE_KEY_KTY, COSE_KTY_SYMMETRIC],
    [COSE_KEY_KID, key.keyId],
    [COSE_KEY_ALG, algIdOf(key.alg)],
    [COSE_KEY_OPS, ops],
    [COSE_KEY_K, key.encKey],
  ]);
  return encodeCbor(map);
}

/** Encodes a COSE key into Bitwarden's padded legacy byte representation (>= 65 bytes). */
export function encodePaddedCoseKey(key: CoseKeyData): Uint8Array {
  return padBytes(encodeCoseKey(key), LEGACY_KEY_MIN_COSE_LEN);
}

/** Decodes a CBOR-encoded COSE_Key into a Bitwarden symmetric key. */
export function decodeCoseKey(cborBytes: Uint8Array): CoseKeyData {
  const decoded = decodeCbor(cborBytes);
  if (!(decoded instanceof Map)) throw new BitwardenCoseError("format");
  const kty = decoded.get(COSE_KEY_KTY);
  if (kty !== COSE_KTY_SYMMETRIC) throw new BitwardenCoseError("unsupported");
  const algId = decoded.get(COSE_KEY_ALG);
  const kid = decoded.get(COSE_KEY_KID);
  const k = decoded.get(COSE_KEY_K);
  if (!(kid instanceof Uint8Array) || kid.length !== KEY_ID_BYTES) throw new BitwardenCoseError("format");
  if (!(k instanceof Uint8Array) || k.length !== 32) throw new BitwardenCoseError("unsupported");

  let alg: CoseKeyAlgorithm;
  if (algId === COSE_ALG_XAES_256_GCM) alg = "xaes256-gcm";
  else if (algId === COSE_ALG_XCHACHA20_POLY1305) alg = "xchacha20-poly1305";
  else if (algId === COSE_ALG_A256GCM) alg = "aes256-gcm";
  else throw new BitwardenCoseError("unsupported");

  const rawOps = decoded.get(COSE_KEY_OPS);
  let ops: number[] | undefined;
  if (rawOps !== undefined) {
    if (!Array.isArray(rawOps) || !rawOps.every((op) => typeof op === "number" && Number.isInteger(op))) {
      throw new BitwardenCoseError("format");
    }
    ops = rawOps as number[];
  }
  return { alg, encKey: k, keyId: kid, ...(ops ? { ops } : {}) };
}

// ---- COSE_Encrypt0 encode / decode ---------------------------------------------------------------------------

function parseContentType(raw: CborValue | undefined): CoseContentType {
  if (raw === CONTENT_TYPE_PADDED_UTF8) return "utf8";
  if (raw === CONTENT_TYPE_PADDED_CBOR) return "cbor-padded";
  if (raw === CONTENT_TYPE_LEGACY_KEY) return "legacy-key";
  if (raw === COAP_COSE_KEY) return "cose-key";
  if (raw === COAP_OCTET_STREAM) return "octet-stream";
  if (raw === COAP_CBOR) return "cbor";
  if (raw === COAP_PKCS8) return "pkcs8";
  throw new BitwardenCoseError("unsupported");
}

function encodeContentType(contentType: CoseContentType): CborValue {
  if (contentType === "utf8") return CONTENT_TYPE_PADDED_UTF8;
  if (contentType === "cbor-padded") return CONTENT_TYPE_PADDED_CBOR;
  if (contentType === "legacy-key") return CONTENT_TYPE_LEGACY_KEY;
  if (contentType === "cose-key") return COAP_COSE_KEY;
  if (contentType === "cbor") return COAP_CBOR;
  if (contentType === "pkcs8") return COAP_PKCS8;
  return COAP_OCTET_STREAM;
}

interface ParsedCoseEncrypt0 {
  protectedBytes: Uint8Array;
  protectedHeader: Map<CborKey, CborValue>;
  unprotectedHeader: Map<CborKey, CborValue>;
  ciphertext: Uint8Array;
}

function parseCoseEncrypt0(bytes: Uint8Array): ParsedCoseEncrypt0 {
  let root = decodeCbor(bytes);
  if (isCborTag(root)) {
    if (root.tag !== COSE_TAG_ENCRYPT0) throw new BitwardenCoseError("format");
    root = root.value;
  }
  if (!Array.isArray(root) || root.length !== 3) throw new BitwardenCoseError("format");
  const [protectedBytes, unprotectedHeader, ciphertext] = root;
  if (!(protectedBytes instanceof Uint8Array)) throw new BitwardenCoseError("format");
  if (!(unprotectedHeader instanceof Map)) throw new BitwardenCoseError("format");
  if (!(ciphertext instanceof Uint8Array)) throw new BitwardenCoseError("format");

  let protectedHeader: Map<CborKey, CborValue>;
  if (protectedBytes.length === 0) {
    protectedHeader = new Map();
  } else {
    const decodedHeader = decodeCbor(protectedBytes);
    if (!(decodedHeader instanceof Map)) throw new BitwardenCoseError("format");
    protectedHeader = decodedHeader;
  }
  return { protectedBytes, protectedHeader, unprotectedHeader, ciphertext };
}

function coseEncrypt0Aad(protectedBytes: Uint8Array): Uint8Array {
  return encodeCbor(["Encrypt0", protectedBytes, new Uint8Array(0)]);
}

export type CoseDecryptionKey =
  | { alg: "xaes256-gcm" | "xchacha20-poly1305" | "aes256-gcm"; encKey: Uint8Array; keyId: Uint8Array }
  | { alg: "aes256-cbc-hmac"; encKey: Uint8Array; macKey: Uint8Array };

/** Decrypts a COSE_Encrypt0 message (type 7 EncString payload) and returns plaintext + content type. */
export function decryptCoseEncrypt0(
  coseBytes: Uint8Array,
  key: CoseDecryptionKey,
): { plaintext: Uint8Array; contentType: CoseContentType; protectedHeader: Map<CborKey, CborValue> } {
  const msg = parseCoseEncrypt0(coseBytes);
  const algId = msg.protectedHeader.get(COSE_HEADER_ALG);
  if (typeof algId !== "number") throw new BitwardenCoseError("format");

  const expectedAlg =
    key.alg === "xaes256-gcm"
      ? COSE_ALG_XAES_256_GCM
      : key.alg === "xchacha20-poly1305"
        ? COSE_ALG_XCHACHA20_POLY1305
        : key.alg === "aes256-gcm"
          ? COSE_ALG_A256GCM
          : COSE_ALG_AES_256_CBC_HMAC_SHA256_AEAD;

  if (algId !== expectedAlg) {
    // Recognised algorithm encrypted under a different key type vs completely unknown algorithm.
    if (
      algId === COSE_ALG_XAES_256_GCM ||
      algId === COSE_ALG_XCHACHA20_POLY1305 ||
      algId === COSE_ALG_A256GCM ||
      algId === COSE_ALG_AES_256_CBC_HMAC_SHA256_AEAD
    ) {
      throw new BitwardenCoseError("unsupported");
    }
    throw new BitwardenCoseError("unsupported");
  }

  const contentType = parseContentType(msg.protectedHeader.get(COSE_HEADER_CONTENT_TYPE));
  const kid = msg.protectedHeader.get(COSE_HEADER_KID);
  if (!(kid instanceof Uint8Array)) throw new BitwardenCoseError("format");
  const expectedKeyId = key.alg === "aes256-cbc-hmac" ? aes256CbcHmacKeyIdRef(key.encKey, key.macKey) : key.keyId;
  if (!constantTimeEqualBytes(kid, expectedKeyId)) throw new BitwardenCoseError("mac");

  const iv = msg.unprotectedHeader.get(COSE_HEADER_IV);
  if (!(iv instanceof Uint8Array)) throw new BitwardenCoseError("format");
  const aad = coseEncrypt0Aad(msg.protectedBytes);

  let raw: Uint8Array;
  if (key.alg === "aes256-cbc-hmac") {
    if (iv.length !== 16) throw new BitwardenCoseError("format");
    raw = aes256CbcHmacAeadDecrypt(key.encKey, key.macKey, iv, msg.ciphertext, aad);
  } else if (key.alg === "xaes256-gcm") {
    if (iv.length !== 24) throw new BitwardenCoseError("format");
    raw = xaes256GcmDecrypt(key.encKey, iv, msg.ciphertext, aad);
  } else if (key.alg === "xchacha20-poly1305") {
    if (iv.length !== 24) throw new BitwardenCoseError("format");
    try {
      raw = xchacha20poly1305(key.encKey, iv, aad).decrypt(msg.ciphertext);
    } catch {
      throw new BitwardenCoseError("mac");
    }
  } else {
    if (iv.length !== 12) throw new BitwardenCoseError("format");
    try {
      raw = aes256GcmDecrypt(key.encKey, iv, msg.ciphertext, aad);
    } catch (err) {
      if (err instanceof BitwardenCoseError) throw err;
      throw new BitwardenCoseError("mac");
    }
  }

  const plaintext = contentType === "utf8" ? unpadBytes(raw) : raw;
  return { plaintext, contentType, protectedHeader: msg.protectedHeader };
}

/** Encrypts plaintext into an untagged COSE_Encrypt0 message for a V2 COSE key (XAES-256-GCM or XChaCha20-Poly1305). */
export function encryptCoseEncrypt0(
  plaintext: Uint8Array,
  key: CoseKeyData,
  contentType: CoseContentType,
  options?: { iv?: Uint8Array; extraProtected?: [number, CborValue][] },
): Uint8Array {
  if (key.ops && !key.ops.includes(COSE_KEY_OP_ENCRYPT)) throw new BitwardenCoseError("unsupported");
  const payload =
    contentType === "utf8"
      ? padBytes(plaintext, TEXT_PAD_BLOCK_SIZE * (1 + Math.floor(plaintext.length / TEXT_PAD_BLOCK_SIZE)))
      : contentType === "cbor-padded"
        ? padBytes(plaintext, DATA_ENVELOPE_PADDING_SIZE)
        : plaintext;

  const protectedMap = new Map<CborKey, CborValue>([
    [COSE_HEADER_ALG, algIdOf(key.alg)],
    [COSE_HEADER_CONTENT_TYPE, encodeContentType(contentType)],
    [COSE_HEADER_KID, key.keyId],
  ]);
  for (const [k, v] of options?.extraProtected ?? []) protectedMap.set(k, v);
  const protectedBytes = encodeCbor(protectedMap);
  const aad = coseEncrypt0Aad(protectedBytes);

  const nonceSize = key.alg === "aes256-gcm" ? 12 : 24;
  const iv = options?.iv ?? globalThis.crypto.getRandomValues(new Uint8Array(nonceSize));
  if (iv.length !== nonceSize) throw new BitwardenCoseError("format");

  let ciphertext: Uint8Array;
  if (key.alg === "xaes256-gcm") {
    ciphertext = xaes256GcmEncrypt(key.encKey, iv, payload, aad);
  } else if (key.alg === "xchacha20-poly1305") {
    ciphertext = xchacha20poly1305(key.encKey, iv, aad).encrypt(payload);
  } else {
    ciphertext = aes256GcmEncrypt(key.encKey, iv, payload, aad);
  }

  const unprotectedMap = new Map<CborKey, CborValue>([[COSE_HEADER_IV, iv]]);
  return encodeCbor([protectedBytes, unprotectedMap, ciphertext]);
}

/**
 * Unseals a Bitwarden `DataEnvelope` (CBOR-encoded payload inside a padded `COSE_Encrypt0`).
 * Validates the content type (`application/x.bitwarden.cbor-padded`) and safe object/content namespaces
 * (missing namespace labels are accepted for backward compatibility; mismatched ones are rejected).
 */
export function unsealDataEnvelope(
  envelopeBytes: Uint8Array,
  cek: CoseKeyData,
  expectedContentNamespace: number,
): CborValue {
  const { plaintext, contentType, protectedHeader } = decryptCoseEncrypt0(envelopeBytes, cek);
  if (contentType !== "cbor-padded") throw new BitwardenCoseError("unsupported");

  const objNs = protectedHeader.get(COSE_SAFE_OBJECT_NAMESPACE);
  if (objNs !== undefined && objNs !== SAFE_OBJECT_DATA_ENVELOPE) throw new BitwardenCoseError("unsupported");
  const contentNs = protectedHeader.get(COSE_SAFE_CONTENT_NAMESPACE);
  if (contentNs !== undefined && contentNs !== expectedContentNamespace) throw new BitwardenCoseError("unsupported");

  const unpadded = unpadBytes(plaintext);
  return decodeCbor(unpadded);
}

/** Seals a CBOR value into a Bitwarden `DataEnvelope` (for test fixtures and round-trips). */
export function sealDataEnvelope(
  value: CborValue,
  cek: CoseKeyData,
  contentNamespace: number,
  iv?: Uint8Array,
): Uint8Array {
  const cborBytes = encodeCbor(value);
  return encryptCoseEncrypt0(cborBytes, cek, "cbor-padded", {
    ...(iv ? { iv } : {}),
    extraProtected: [
      [COSE_SAFE_OBJECT_NAMESPACE, SAFE_OBJECT_DATA_ENVELOPE],
      [COSE_SAFE_CONTENT_NAMESPACE, contentNamespace],
    ],
  });
}

/** Converts a decoded CBOR value into plain JS objects/arrays/primitives (for `CipherBlobV1` reading). */
export function cborToPlain(value: CborValue): unknown {
  if (isCborTag(value)) return cborToPlain(value.value);
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of value.entries()) out[String(k)] = cborToPlain(v);
    return out;
  }
  if (Array.isArray(value)) return value.map(cborToPlain);
  return value;
}

/** Converts a plain JSON-like value into a CBOR value (maps with string keys). */
export function plainToCbor(value: unknown): CborValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") return value;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(plainToCbor);
  if (typeof value === "object") {
    const map = new Map<CborKey, CborValue>();
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) map.set(k, plainToCbor(v));
    }
    return map;
  }
  throw new BitwardenCoseError("format");
}
