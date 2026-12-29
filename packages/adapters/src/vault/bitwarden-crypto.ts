/**
 * The part of Bitwarden's cryptography the Vault's Bitwarden source needs (ADR 0144): the master key from
 * the master password (PBKDF2-SHA256 or Argon2id, with the account's own settings), its HKDF stretch, the user key it
 * protects (V1 64-byte AES-256-CBC-HMAC or V2 COSE XAES-256-GCM / XChaCha20-Poly1305), per-cipher keys, EncStrings
 * of type 2 (AES-256-CBC with HMAC-SHA256) and type 7 (COSE_Encrypt0), and V2 sealed cipher blobs (`DataEnvelope`).
 *
 * Nothing here keeps a key or logs one. The caller holds the user key in memory for a few minutes at most.
 *
 * PBKDF2 runs on WebCrypto (native, off the event loop: 600,000 rounds are the default), Argon2id runs on native
 * `node:crypto.argon2` (off the event loop in the threadpool, falling back to `@noble/hashes` when absent), and
 * AES-256-CBC / HMAC-SHA256 run on native `node:crypto`.
 */
import * as nodeCrypto from "node:crypto";
import { argon2idAsync } from "@noble/hashes/argon2.js";
import {
  BitwardenCoseError,
  type CoseDecryptionKey,
  type CoseKeyAlgorithm,
  type CoseKeyData,
  cborToPlain,
  DATA_ENVELOPE_VAULT_ITEM,
  decodeCoseKey,
  decryptCoseEncrypt0,
  encodeCoseKey,
  encodePaddedCoseKey,
  encryptCoseEncrypt0,
  KEY_ID_BYTES,
  plainToCbor,
  sealDataEnvelope,
  unpadBytes,
  unsealDataEnvelope,
} from "./bitwarden-cose";

/** The account's key derivation, as its server reports it. Argon2id memory is in MiB, as Bitwarden counts it. */
export type BitwardenKdf =
  | { type: "pbkdf2"; iterations: number }
  | { type: "argon2id"; iterations: number; memoryMiB: number; parallelism: number };

/** An AES-256-CBC key with its HMAC-SHA256 key (Bitwarden's V1 symmetric key: 64 bytes, encryption key first). */
export interface SymmetricKey {
  alg?: "aes256-cbc-hmac";
  encKey: Uint8Array;
  macKey: Uint8Array;
}

/** A COSE-encoded V2 symmetric key (XAES-256-GCM, XChaCha20-Poly1305, or AES-256-GCM). */
export interface CoseSymmetricKey extends CoseKeyData {
  alg: CoseKeyAlgorithm;
}

/** Any Bitwarden symmetric key supported by this client (V1 AES-CBC-HMAC or V2 COSE key). */
export type BitwardenKey = SymmetricKey | CoseSymmetricKey;

export function isCoseKey(key: BitwardenKey): key is CoseSymmetricKey {
  return "keyId" in key;
}

export type BitwardenCryptoFailure =
  /** The MAC didn't match: the wrong key (a wrong master password, for the user key) or changed data. */
  | "mac"
  /** The text isn't an EncString or COSE payload we can read. */
  | "format"
  /** The padding was wrong after decrypting (legacy unauthenticated user key or padded COSE payload). */
  | "padding"
  /** An EncString type, COSE algorithm, blob format version, or key size this client doesn't read. */
  | "unsupported"
  /** The account's key derivation settings are out of the range Bitwarden itself allows (or this server's). */
  | "kdf";

/** A failure of this module. Its message is ours and never carries key material or plaintext. */
export class BitwardenCryptoError extends Error {
  constructor(readonly reason: BitwardenCryptoFailure) {
    super(`Bitwarden crypto: ${reason}`);
    this.name = "BitwardenCryptoError";
  }
}

function mapCose<T>(run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof BitwardenCoseError) throw new BitwardenCryptoError(err.reason);
    throw err;
  }
}

/** The floors Bitwarden's own clients refuse to go below. */
const PBKDF2_MIN_ITERATIONS = 5_000;
const PBKDF2_MAX_ITERATIONS = 2_000_000;
const ARGON2_MIN_ITERATIONS = 2;
const ARGON2_MAX_ITERATIONS = 10;
const ARGON2_MIN_MEMORY_MIB = 16;
/**
 * Bitwarden allows up to 1 GiB. Argon2id here is pure JS in the server's own memory, so a ceiling keeps one
 * connection from taking the server down; the default (64 MiB) is well under it.
 */
export const ARGON2_MAX_MEMORY_MIB = 256;
/**
 * The most work one derivation may take, as MiB of memory times iterations (ADR 0144): the account's server picks
 * the settings, and the time Argon2id takes here grows with both, so their product is capped too. Bitwarden's
 * default (64 MiB, 3 iterations) is under it; 64 MiB with 4 iterations is the most at that memory.
 */
export const ARGON2_MAX_WORK_MIB_ITERATIONS = 256;
const ARGON2_MIN_PARALLELISM = 1;
const ARGON2_MAX_PARALLELISM = 16;

const IV_BYTES = 16;
const MAC_BYTES = 32;
const KEY_BYTES = 32;
const HKDF_BLOCK_1 = Buffer.from([1]);

type NativeArgon2Fn = (
  algorithm: "argon2id",
  parameters: {
    message: Uint8Array;
    nonce: Uint8Array;
    memory: number;
    passes: number;
    parallelism: number;
    tagLength: number;
  },
  callback: (err: Error | null, derivedKey: Buffer) => void,
) => void;

const { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } = nodeCrypto;
const nativeArgon2 = (nodeCrypto as unknown as { argon2?: NativeArgon2Fn }).argon2;

const encoder = new TextEncoder();
const utf8 = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text);

function sha256Bytes(data: Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

/** Strict base64 (standard alphabet, padded), or null. */
export function fromBase64(text: string): Uint8Array | null {
  if (!text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const buf = Buffer.from(text, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/** Lowercase hex encoding (used for Bitwarden's 32-char `KeyId` values). */
export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Compares two MACs in time that depends only on their length (a MAC's length is public). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  return a.length === 0 || timingSafeEqual(a, b);
}

/** Whether the account's KDF settings are ones Bitwarden allows and this server can run. */
export function kdfSupported(kdf: BitwardenKdf): boolean {
  const int = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;
  if (kdf.type === "pbkdf2") return int(kdf.iterations, PBKDF2_MIN_ITERATIONS, PBKDF2_MAX_ITERATIONS);
  return (
    int(kdf.iterations, ARGON2_MIN_ITERATIONS, ARGON2_MAX_ITERATIONS) &&
    int(kdf.memoryMiB, ARGON2_MIN_MEMORY_MIB, ARGON2_MAX_MEMORY_MIB) &&
    int(kdf.parallelism, ARGON2_MIN_PARALLELISM, ARGON2_MAX_PARALLELISM) &&
    kdf.memoryMiB * kdf.iterations <= ARGON2_MAX_WORK_MIB_ITERATIONS
  );
}

/**
 * The master key: PBKDF2-SHA256(password, salt) or Argon2id(password, SHA-256(salt)), 32 bytes. The salt (usually
 * the account's email, or `MasterPasswordUnlock.Salt` on newer accounts) is trimmed and lowercased first, as every
 * Bitwarden client does. The password is used exactly as typed.
 */
export async function deriveMasterKey(password: string, saltText: string, kdf: BitwardenKdf): Promise<Uint8Array> {
  if (!kdfSupported(kdf)) throw new BitwardenCryptoError("kdf");
  const salt = utf8(saltText.trim().toLowerCase());
  const secret = utf8(password);
  try {
    if (kdf.type === "pbkdf2") {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) throw new BitwardenCryptoError("unsupported");
      const base = await subtle.importKey("raw", secret, "PBKDF2", false, ["deriveBits"]);
      const bits = await subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt, iterations: kdf.iterations },
        base,
        KEY_BYTES * 8,
      );
      return new Uint8Array(bits);
    }
    const memoryKiB = kdf.memoryMiB * 1024;
    const nonce = sha256Bytes(salt);
    if (typeof nativeArgon2 === "function") {
      return await new Promise<Uint8Array>((resolve, reject) => {
        nativeArgon2(
          "argon2id",
          {
            message: secret,
            nonce,
            memory: memoryKiB,
            passes: kdf.iterations,
            parallelism: kdf.parallelism,
            tagLength: KEY_BYTES,
          },
          (err, derivedKey) => {
            if (err) reject(err);
            else resolve(new Uint8Array(derivedKey));
          },
        );
      });
    }
    return await argon2idAsync(secret, nonce, {
      t: kdf.iterations,
      m: memoryKiB,
      p: kdf.parallelism,
      dkLen: KEY_BYTES,
      maxmem: memoryKiB * 1024,
    });
  } finally {
    secret.fill(0);
  }
}

/** The stretched master key: HKDF-Expand(SHA-256) of the master key with info `enc` and `mac`, 32 bytes each. */
export function stretchMasterKey(masterKey: Uint8Array): SymmetricKey {
  if (masterKey.length !== KEY_BYTES) throw new BitwardenCryptoError("unsupported");
  const expandOne = (info: string) =>
    new Uint8Array(createHmac("sha256", masterKey).update(info, "utf8").update(HKDF_BLOCK_1).digest());
  return {
    encKey: expandOne("enc"),
    macKey: expandOne("mac"),
  };
}

/** A 64-byte V1 key as Bitwarden stores it (encryption key, then MAC key). */
export function symmetricKeyFrom(bytes: Uint8Array): SymmetricKey {
  if (bytes.length !== KEY_BYTES * 2) throw new BitwardenCryptoError("unsupported");
  return { encKey: bytes.slice(0, KEY_BYTES), macKey: bytes.slice(KEY_BYTES) };
}

/** Generates a fresh V2 COSE symmetric key (XAES-256-GCM, XChaCha20-Poly1305, or AES-256-GCM). */
export function makeCoseKey(alg: CoseKeyAlgorithm = "xaes256-gcm"): CoseSymmetricKey {
  return {
    alg,
    encKey: globalThis.crypto.getRandomValues(new Uint8Array(KEY_BYTES)),
    keyId: globalThis.crypto.getRandomValues(new Uint8Array(KEY_ID_BYTES)),
  };
}

/**
 * Decodes a Bitwarden legacy byte-array symmetric key: 64 bytes for V1 AES-256-CBC-HMAC, or > 64 bytes for a
 * PKCS7-like padded COSE_Key (Bitwarden V2).
 */
export function bitwardenKeyFromLegacyBytes(bytes: Uint8Array): BitwardenKey {
  if (bytes.length === KEY_BYTES * 2) return symmetricKeyFrom(bytes);
  if (bytes.length > KEY_BYTES * 2) {
    return mapCose(() => decodeCoseKey(unpadBytes(bytes)));
  }
  throw new BitwardenCryptoError("unsupported");
}

function toCoseDecryptionKey(key: BitwardenKey): CoseDecryptionKey {
  if (isCoseKey(key)) return key;
  return { alg: "aes256-cbc-hmac", encKey: key.encKey, macKey: key.macKey };
}

type ParsedEncString =
  | { type: 2; iv: Uint8Array; data: Uint8Array; mac: Uint8Array }
  | { type: 0; iv: Uint8Array; data: Uint8Array }
  | { type: 7; data: Uint8Array };

/**
 * Parses an EncString: `2.iv|data|mac`, legacy `0.iv|data` (only ever for a user key), or `7.cose_encrypt0`
 * (Bitwarden V2 COSE_Encrypt0), with every part's size checked.
 */
export function parseEncString(text: string): ParsedEncString {
  const dot = text.indexOf(".");
  if (dot < 1) throw new BitwardenCryptoError("format");
  const type = text.slice(0, dot);
  const parts = text.slice(dot + 1).split("|");
  if (type === "7") {
    if (parts.length !== 1) throw new BitwardenCryptoError("format");
    const data = fromBase64(parts[0] ?? "");
    if (!data || data.length === 0) throw new BitwardenCryptoError("format");
    return { type: 7, data };
  }
  if (type !== "2" && type !== "0") throw new BitwardenCryptoError("unsupported");
  const iv = fromBase64(parts[0] ?? "");
  const data = fromBase64(parts[1] ?? "");
  if (!iv || iv.length !== IV_BYTES || !data || data.length === 0 || data.length % 16 !== 0) {
    throw new BitwardenCryptoError("format");
  }
  if (type === "0") {
    if (parts.length !== 2) throw new BitwardenCryptoError("format");
    return { type: 0, iv, data };
  }
  const mac = parts.length === 3 ? fromBase64(parts[2] ?? "") : null;
  if (!mac || mac.length !== MAC_BYTES) throw new BitwardenCryptoError("format");
  return { type: 2, iv, data, mac };
}

function aesCbcDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  try {
    const decipher = createDecipheriv("aes-256-cbc", key, iv);
    const part1 = decipher.update(data);
    const part2 = decipher.final();
    const out = part1.length === 0 ? part2 : part2.length === 0 ? part1 : Buffer.concat([part1, part2]);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch {
    throw new BitwardenCryptoError("padding");
  }
}

function aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, plain: Uint8Array): Buffer {
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const part1 = cipher.update(plain);
  const part2 = cipher.final();
  return part1.length === 0 ? part2 : part2.length === 0 ? part1 : Buffer.concat([part1, part2]);
}

function hmacIvData(macKey: Uint8Array, iv: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", macKey).update(iv).update(data).digest();
}

/**
 * Decrypts an EncString of type 2 (AES-256-CBC + HMAC-SHA256) or type 7 (COSE_Encrypt0).
 * Authentication tags / MACs are always verified before returning plaintext.
 */
export function decryptBytes(encString: string, key: BitwardenKey): Uint8Array {
  const parsed = parseEncString(encString);
  if (parsed.type === 2) {
    if (isCoseKey(key)) throw new BitwardenCryptoError("unsupported");
    const expected = hmacIvData(key.macKey, parsed.iv, parsed.data);
    if (!constantTimeEqual(expected, parsed.mac)) throw new BitwardenCryptoError("mac");
    return aesCbcDecrypt(key.encKey, parsed.iv, parsed.data);
  }
  if (parsed.type === 7) {
    return mapCose(() => decryptCoseEncrypt0(parsed.data, toCoseDecryptionKey(key)).plaintext);
  }
  throw new BitwardenCryptoError("unsupported");
}

const decoder = new TextDecoder("utf-8", { fatal: true });

/** Decrypts an EncString of type 2 or type 7 holding UTF-8 text (a name, username, website, password). */
export function decryptString(encString: string, key: BitwardenKey): string {
  const bytes = decryptBytes(encString, key);
  try {
    return decoder.decode(bytes);
  } catch {
    throw new BitwardenCryptoError("format");
  }
}

/** Unwraps a symmetric key (V1 64-byte or V2 COSE_Key) from an EncString of type 2 or type 7. */
export function decryptSymmetricKey(encString: string, key: BitwardenKey): BitwardenKey {
  const parsed = parseEncString(encString);
  if (parsed.type === 2) {
    return bitwardenKeyFromLegacyBytes(decryptBytes(encString, key));
  }
  if (parsed.type === 7) {
    return mapCose(() => {
      const { plaintext, contentType } = decryptCoseEncrypt0(parsed.data, toCoseDecryptionKey(key));
      if (contentType === "cose-key") return decodeCoseKey(plaintext);
      if (contentType === "legacy-key") return bitwardenKeyFromLegacyBytes(plaintext);
      throw new BitwardenCoseError("unsupported");
    });
  }
  throw new BitwardenCryptoError("unsupported");
}

/**
 * The user key from the account's protected key and its master key. Type 2 (the norm for both V1 and V2 accounts)
 * is checked with the stretched master key's MAC, so a wrong master password fails with `mac`; the plaintext is
 * either 64 bytes (V1 AES-256-CBC-HMAC) or a padded COSE_Key (> 64 bytes, V2 XAES-256-GCM / XChaCha20-Poly1305).
 * Type 0 is the legacy form older accounts may still have: plain AES-256-CBC under the master key itself.
 */
export function decryptUserKey(protectedKey: string, masterKey: Uint8Array): BitwardenKey {
  const parsed = parseEncString(protectedKey);
  if (parsed.type === 0) {
    const bytes = aesCbcDecrypt(masterKey, parsed.iv, parsed.data);
    if (bytes.length !== KEY_BYTES * 2) throw new BitwardenCryptoError("padding");
    return symmetricKeyFrom(bytes);
  }
  if (parsed.type !== 2) throw new BitwardenCryptoError("unsupported");
  const stretched = stretchMasterKey(masterKey);
  try {
    return bitwardenKeyFromLegacyBytes(decryptBytes(protectedKey, stretched));
  } finally {
    stretched.encKey.fill(0);
    stretched.macKey.fill(0);
  }
}

/** Encrypts bytes as an EncString: type 2 for V1 keys, type 7 (`COSE_Encrypt0` OctetStream) for V2 COSE keys. */
export function encryptBytes(plain: Uint8Array, key: BitwardenKey, iv?: Uint8Array): string {
  if (isCoseKey(key)) {
    const cose = mapCose(() => encryptCoseEncrypt0(plain, key, "octet-stream", iv ? { iv } : undefined));
    return `7.${toBase64(cose)}`;
  }
  const nonce = iv ?? randomBytes(IV_BYTES);
  const data = aesCbcEncrypt(key.encKey, nonce, plain);
  const mac = hmacIvData(key.macKey, nonce, data);
  return `2.${toBase64(nonce)}|${data.toString("base64")}|${mac.toString("base64")}`;
}

/** Encrypts text as an EncString: type 2 for V1 keys, type 7 (32-byte padded UTF-8 `COSE_Encrypt0`) for V2 COSE keys. */
export function encryptString(plain: string, key: BitwardenKey, iv?: Uint8Array): string {
  if (isCoseKey(key)) {
    const cose = mapCose(() => encryptCoseEncrypt0(utf8(plain), key, "utf8", iv ? { iv } : undefined));
    return `7.${toBase64(cose)}`;
  }
  return encryptBytes(utf8(plain), key, iv);
}

/** Wraps a symmetric key under `wrappingKey` (matching Bitwarden's `KeyStoreContext::wrap_symmetric_key`). */
export function wrapSymmetricKey(keyToWrap: BitwardenKey, wrappingKey: BitwardenKey, iv?: Uint8Array): string {
  if (!isCoseKey(wrappingKey)) {
    const bytes = isCoseKey(keyToWrap)
      ? mapCose(() => encodePaddedCoseKey(keyToWrap))
      : concat(keyToWrap.encKey, keyToWrap.macKey);
    return encryptBytes(bytes, wrappingKey, iv);
  }
  return mapCose(() => {
    if (isCoseKey(keyToWrap)) {
      const cose = encryptCoseEncrypt0(encodeCoseKey(keyToWrap), wrappingKey, "cose-key", iv ? { iv } : undefined);
      return `7.${toBase64(cose)}`;
    }
    const raw = concat(keyToWrap.encKey, keyToWrap.macKey);
    const cose = encryptCoseEncrypt0(raw, wrappingKey, "legacy-key", iv ? { iv } : undefined);
    return `7.${toBase64(cose)}`;
  });
}

// ---- V2 Sealed Cipher Blobs (`SealedCipherBlob` + `DataEnvelope`) --------------------------------------------

export interface DecryptedCipherBlob {
  name: string;
  notes?: string;
  type: string;
  login?: {
    username?: string;
    password?: string;
    uris: { uri?: string; match?: number | null }[];
  };
}

const SEALED_BLOB_FORMAT_VERSION = 1;

/**
 * Whether a cipher's `Data` field is a Bitwarden V2 `SealedCipherBlob` (JSON object carrying `format_version`).
 * Matches `bitwarden_vault::cipher::blob::try_parse_blob`.
 */
export function parseSealedCipherBlobEnvelope(
  raw: string | undefined,
): { format_version: unknown; wrapped_cek: unknown; envelope: unknown } | null {
  if (!raw?.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (!Object.hasOwn(obj, "format_version")) return null;
  return { format_version: obj.format_version, wrapped_cek: obj.wrapped_cek, envelope: obj.envelope };
}

/**
 * Unseals a Bitwarden V2 `SealedCipherBlob` (`Cipher.Data` JSON containing `format_version: 1`, `wrapped_cek`,
 * and base64 `DataEnvelope`) under `wrappingKey` (the cipher's own key if present, else the user key).
 */
export function decryptCipherBlob(raw: string, wrappingKey: BitwardenKey): DecryptedCipherBlob {
  const sealed = parseSealedCipherBlobEnvelope(raw);
  if (!sealed) throw new BitwardenCryptoError("format");
  if (sealed.format_version !== SEALED_BLOB_FORMAT_VERSION) throw new BitwardenCryptoError("unsupported");
  if (typeof sealed.wrapped_cek !== "string" || typeof sealed.envelope !== "string") {
    throw new BitwardenCryptoError("format");
  }
  const cek = decryptSymmetricKey(sealed.wrapped_cek, wrappingKey);
  if (!isCoseKey(cek)) throw new BitwardenCryptoError("unsupported");
  const envelopeBytes = fromBase64(sealed.envelope);
  if (!envelopeBytes) throw new BitwardenCryptoError("format");

  const decoded = mapCose(() => cborToPlain(unsealDataEnvelope(envelopeBytes, cek, DATA_ENVELOPE_VAULT_ITEM)));
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new BitwardenCryptoError("format");
  const root = decoded as Record<string, unknown>;
  if (root.version !== "1") throw new BitwardenCryptoError("unsupported");
  const content = root.content;
  if (!content || typeof content !== "object" || Array.isArray(content)) throw new BitwardenCryptoError("format");
  const body = content as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name : "";
  const notes = typeof body.notes === "string" ? body.notes : undefined;
  const typeData = body.typeData;
  if (!typeData || typeof typeData !== "object" || Array.isArray(typeData)) throw new BitwardenCryptoError("format");
  const typed = typeData as Record<string, unknown>;
  const type = typeof typed.type === "string" ? typed.type : "";
  if (type !== "login") {
    return { name, ...(notes !== undefined ? { notes } : {}), type };
  }
  const username = typeof typed.username === "string" ? typed.username : undefined;
  const password = typeof typed.password === "string" ? typed.password : undefined;
  const rawUris = Array.isArray(typed.uris) ? typed.uris : [];
  const uris: { uri?: string; match?: number | null }[] = [];
  for (const entry of rawUris) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const uri = typeof rec.uri === "string" ? rec.uri : undefined;
    const match = typeof rec.match === "number" && Number.isInteger(rec.match) ? rec.match : null;
    uris.push({ ...(uri !== undefined ? { uri } : {}), match });
  }
  return {
    name,
    ...(notes !== undefined ? { notes } : {}),
    type,
    login: {
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      uris,
    },
  };
}

/** Seals a login into a Bitwarden V2 `SealedCipherBlob` JSON string (for tests and round-trip verification). */
export function sealLoginCipherBlob(
  login: {
    name: string;
    notes?: string;
    username?: string;
    password?: string;
    uris?: { uri: string; match?: number | null }[];
  },
  wrappingKey: BitwardenKey,
): string {
  const cek = makeCoseKey("aes256-gcm");
  const wrappedCek = wrapSymmetricKey(cek, wrappingKey);
  const payload = {
    version: "1",
    content: {
      name: login.name,
      notes: login.notes ?? null,
      typeData: {
        type: "login",
        username: login.username ?? null,
        password: login.password ?? null,
        uris: (login.uris ?? []).map((u) => ({ uri: u.uri, match: u.match ?? null })),
        totp: null,
        autofillOnPageLoad: null,
        httpAuthenticationEnabled: false,
      },
    },
  };
  const envelope = mapCose(() => sealDataEnvelope(plainToCbor(payload), cek, DATA_ENVELOPE_VAULT_ITEM));
  return JSON.stringify({
    format_version: SEALED_BLOB_FORMAT_VERSION,
    wrapped_cek: wrappedCek,
    envelope: toBase64(envelope),
  });
}
