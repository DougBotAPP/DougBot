import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { type DougTeamTexts, textsOfBundle } from "./texts";

/**
 * The Doug team's texts sealed (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md,
 * docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md): the bundle (`{ agents, skills, skillFiles? }`) as
 * JSON, gzipped and encrypted with AES-256-GCM, so the published image and relay transport never carry readable craft.
 *
 *   v1: [magic "DOUGCRAFT1", 10 B][version 0x01][iv, 12 B][GCM tag, 16 B][ciphertext]
 *   v2: [magic "DOUGCRAFT2", 10 B][version 0x02][salt, 32 B][iv, 12 B][GCM tag, 16 B][ciphertext]
 *
 * v2 derives a unique per-bundle 256-bit key via HKDF-SHA-256 with a random 32-byte salt and optional installation
 * binding (`binding`, e.g. `installation:<id>`) authenticated in both HKDF info and AES-GCM AAD, so a bundle sealed
 * for one installation cannot open under another binding. Node's modules and `texts.ts` only: the image's build runs
 * it before anything is installed.
 */

export const SEALED_MAGIC = "DOUGCRAFT1";
export const SEALED_VERSION = 1;
export const SEALED_MAGIC_V2 = "DOUGCRAFT2";
export const SEALED_VERSION_V2 = 2;

const MAGIC_V1 = Buffer.from(SEALED_MAGIC, "ascii");
const MAGIC_V2 = Buffer.from(SEALED_MAGIC_V2, "ascii");
const SALT_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_V1_BYTES = MAGIC_V1.length + 1 + IV_BYTES + TAG_BYTES;
const HEADER_V2_BYTES = MAGIC_V2.length + 1 + SALT_BYTES + IV_BYTES + TAG_BYTES;
/** X25519 SubjectPublicKeyInfo (DER) prefix for raw 32-byte public keys (RFC 8410). */
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
/** The most a sealed bundle may grow to once opened: far above the whole team's texts, far below a zip bomb. */
const MAX_OPENED_BYTES = 64 * 1024 * 1024;

/** Why a sealed bundle could not be opened. Its message never quotes the bytes, opened or not. */
export class SealedBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealedBundleError";
  }
}

function rawKeyBytes(keyInput: string | Uint8Array): Buffer {
  if (typeof keyInput === "string") {
    const text = keyInput.trim();
    if (!text) throw new SealedBundleError("The house craft key is empty");
    return /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "utf8");
  }
  if (keyInput.byteLength === 0) throw new SealedBundleError("The house craft key is empty");
  return Buffer.from(keyInput);
}

/**
 * The 32-byte key a v1 sealed bundle is encrypted with, from what an operator holds: raw bytes, 64 hex characters, or
 * any other text (a passphrase or a base64 key) as its UTF-8 bytes. Whatever came in goes through HKDF-SHA-256 with
 * this format's own salt and label, so the same input never keys anything else.
 */
export function normalizeCraftKey(keyInput: string | Uint8Array): Buffer {
  const raw = rawKeyBytes(keyInput);
  return Buffer.from(hkdfSync("sha256", raw, "dougbot-craft-v1", "dougbot:house-material:v1", 32));
}

function deriveCraftKeyV2(keyInput: string | Uint8Array, salt: Uint8Array, binding = ""): Buffer {
  const raw = rawKeyBytes(keyInput);
  const info = binding ? `dougbot:house-material:v2:${binding}` : "dougbot:house-material:v2";
  try {
    return Buffer.from(hkdfSync("sha256", raw, salt, info, 32));
  } finally {
    raw.fill(0);
  }
}

function aadV2(salt: Uint8Array, binding = ""): Buffer {
  return Buffer.concat([MAGIC_V2, Buffer.from([SEALED_VERSION_V2]), Buffer.from(salt), Buffer.from(binding, "utf8")]);
}

export interface SealHouseBundleOptions {
  /** Format version (defaults to 2: per-bundle salt + optional installation binding). Pass `1` for legacy v1. */
  version?: 1 | 2;
  /** Optional installation/context binding authenticated in v2 HKDF info and GCM AAD. */
  binding?: string;
}

export interface OpenHouseBundleOptions {
  /** Expected installation/context binding for v2 bundles sealed with one. */
  binding?: string;
}

/** Seals a bundle of the texts: checked first (`textsOfBundle`), so what is sealed is what a server can read. */
export function sealHouseBundle(
  bundle: DougTeamTexts,
  keyInput: string | Uint8Array,
  options: SealHouseBundleOptions = {},
): Buffer {
  const texts = textsOfBundle(bundle);
  const version = options.version ?? SEALED_VERSION_V2;
  const plain = gzipSync(Buffer.from(JSON.stringify(texts), "utf8"));
  if (version === SEALED_VERSION) {
    const key = normalizeCraftKey(keyInput);
    const iv = randomBytes(IV_BYTES);
    try {
      const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(MAGIC_V1);
      const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([MAGIC_V1, Buffer.from([SEALED_VERSION]), iv, cipher.getAuthTag(), ciphertext]);
    } finally {
      key.fill(0);
    }
  }
  const binding = options.binding?.trim() ?? "";
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = deriveCraftKeyV2(keyInput, salt, binding);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aadV2(salt, binding));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC_V2, Buffer.from([SEALED_VERSION_V2]), salt, iv, cipher.getAuthTag(), ciphertext]);
  } finally {
    key.fill(0);
  }
}

/** Returns the sealed format version (`1` or `2`), or `null` when the bytes do not start with a known magic. */
export function sealedBundleVersion(bytes: Uint8Array): 1 | 2 | null {
  if (bytes.byteLength < MAGIC_V1.length) return null;
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, MAGIC_V1.length);
  if (head.equals(MAGIC_V2)) return 2;
  if (head.equals(MAGIC_V1)) return 1;
  return null;
}

/** Whether bytes are a sealed bundle (v1 or v2): they start with a format magic. */
export function isSealedBundle(bytes: Uint8Array): boolean {
  return sealedBundleVersion(bytes) !== null;
}

/**
 * Opens a sealed bundle (v1 or v2) in memory. A wrong key, wrong binding, changed byte or broken payload is a
 * `SealedBundleError` and nothing else: the texts are opened whole and checked, or not at all.
 */
export function openHouseBundle(
  bytes: Uint8Array,
  keyInput: string | Uint8Array,
  options: OpenHouseBundleOptions = {},
): DougTeamTexts {
  const all = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kind = sealedBundleVersion(all);
  if (kind === null) throw new SealedBundleError("Not a sealed house craft bundle");

  let plain: Buffer;
  if (kind === 1) {
    if (all.byteLength <= HEADER_V1_BYTES) throw new SealedBundleError("The sealed house craft bundle is cut short");
    const version = all[MAGIC_V1.length];
    if (version !== SEALED_VERSION)
      throw new SealedBundleError(`The sealed house craft bundle is of version ${version}, not ${SEALED_VERSION}`);
    const key = normalizeCraftKey(keyInput);
    const ivAt = MAGIC_V1.length + 1;
    const iv = all.subarray(ivAt, ivAt + IV_BYTES);
    const tag = all.subarray(ivAt + IV_BYTES, HEADER_V1_BYTES);
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(MAGIC_V1);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(all.subarray(HEADER_V1_BYTES)), decipher.final()]);
    } catch {
      throw new SealedBundleError("The sealed house craft bundle could not be opened: wrong key, or changed or broken");
    } finally {
      key.fill(0);
    }
  } else {
    if (all.byteLength <= HEADER_V2_BYTES) throw new SealedBundleError("The sealed house craft bundle is cut short");
    const version = all[MAGIC_V2.length];
    if (version !== SEALED_VERSION_V2)
      throw new SealedBundleError(`The sealed house craft bundle is of version ${version}, not ${SEALED_VERSION_V2}`);
    const binding = options.binding?.trim() ?? "";
    const saltAt = MAGIC_V2.length + 1;
    const salt = all.subarray(saltAt, saltAt + SALT_BYTES);
    const ivAt = saltAt + SALT_BYTES;
    const iv = all.subarray(ivAt, ivAt + IV_BYTES);
    const tag = all.subarray(ivAt + IV_BYTES, HEADER_V2_BYTES);
    const key = deriveCraftKeyV2(keyInput, salt, binding);
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(aadV2(salt, binding));
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(all.subarray(HEADER_V2_BYTES)), decipher.final()]);
    } catch {
      throw new SealedBundleError("The sealed house craft bundle could not be opened: wrong key, or changed or broken");
    } finally {
      key.fill(0);
    }
  }

  let value: unknown;
  try {
    value = JSON.parse(gunzipSync(plain, { maxOutputLength: MAX_OPENED_BYTES }).toString("utf8"));
  } catch {
    throw new SealedBundleError("The sealed house craft bundle opened, but its content is broken");
  }
  try {
    return textsOfBundle(value);
  } catch {
    throw new SealedBundleError("The sealed house craft bundle opened, but it is not a bundle of the texts");
  }
}

/* ---------- Ephemeral X25519 key transport (relay -> installation, forward secrecy) ---------- */

function publicKeyToRawBase64Url(pub: KeyObject): string {
  const der = pub.export({ type: "spki", format: "der" }) as Buffer;
  return der.subarray(X25519_SPKI_PREFIX.length).toString("base64url");
}

function rawBase64UrlToPublicKey(rawB64: string): KeyObject {
  const trimmed = rawB64.trim();
  if (!/^[A-Za-z0-9_-]{42,44}$/.test(trimmed))
    throw new SealedBundleError("Invalid ephemeral craft public key encoding");
  const raw = Buffer.from(trimmed, "base64url");
  if (raw.byteLength !== 32) throw new SealedBundleError("Invalid ephemeral craft public key length");
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

export interface CraftEphemeralKeyPair {
  /** Base64url-encoded 32-byte raw X25519 public key sent to the relay. */
  publicKey: string;
  /** In-memory ephemeral X25519 private key (never serialized or written to disk). */
  privateKey: KeyObject;
}

/** Generates a single-use X25519 key pair in memory for receiving a wrapped per-installation craft session key. */
export function generateCraftKeyPair(): CraftEphemeralKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { publicKey: publicKeyToRawBase64Url(publicKey), privateKey };
}

export interface WrappedCraftKey {
  /** Relay's ephemeral X25519 public key (base64url raw 32 bytes). */
  serverPublicKey: string;
  /** Base64url-encoded [iv (12 B) | tag (16 B) | ciphertext] of the per-installation session key. */
  wrappedKey: string;
}

/**
 * Wraps a fresh per-installation session key to the installation's ephemeral X25519 public key using ECDH +
 * HKDF-SHA-256 + AES-256-GCM, authenticating both ephemeral public keys and the installation binding.
 */
export function wrapCraftKeyForClient(
  sessionKey: Uint8Array,
  clientPublicKeyB64: string,
  binding: string,
): WrappedCraftKey {
  if (sessionKey.byteLength !== 32) throw new SealedBundleError("Craft session key must be 32 bytes");
  const clientPub = rawBase64UrlToPublicKey(clientPublicKeyB64);
  const server = generateKeyPairSync("x25519");
  const serverPublicKey = publicKeyToRawBase64Url(server.publicKey);
  const shared = diffieHellman({ privateKey: server.privateKey, publicKey: clientPub });
  const aad = Buffer.from(`dougbot:craft-x25519:v1:${binding}:${serverPublicKey}:${clientPublicKeyB64}`, "utf8");
  const kek = Buffer.from(hkdfSync("sha256", shared, "dougbot-craft-x25519-v1", aad, 32));
  const iv = randomBytes(IV_BYTES);
  try {
    const cipher = createCipheriv("aes-256-gcm", kek, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const enc = Buffer.concat([cipher.update(sessionKey), cipher.final()]);
    return {
      serverPublicKey,
      wrappedKey: Buffer.concat([iv, cipher.getAuthTag(), enc]).toString("base64url"),
    };
  } finally {
    shared.fill(0);
    kek.fill(0);
  }
}

/** Unwraps a per-installation craft session key received from the relay using the client's ephemeral private key. */
export function unwrapCraftKeyFromRelay(
  wrapped: WrappedCraftKey,
  clientKeyPair: CraftEphemeralKeyPair,
  binding: string,
): Buffer {
  const serverPub = rawBase64UrlToPublicKey(wrapped.serverPublicKey);
  const blob = Buffer.from(wrapped.wrappedKey.trim(), "base64url");
  if (blob.byteLength <= IV_BYTES + TAG_BYTES) throw new SealedBundleError("Wrapped craft key is cut short");
  const iv = blob.subarray(0, IV_BYTES);
  const tag = blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const enc = blob.subarray(IV_BYTES + TAG_BYTES);
  const shared = diffieHellman({ privateKey: clientKeyPair.privateKey, publicKey: serverPub });
  const aad = Buffer.from(
    `dougbot:craft-x25519:v1:${binding}:${wrapped.serverPublicKey}:${clientKeyPair.publicKey}`,
    "utf8",
  );
  const kek = Buffer.from(hkdfSync("sha256", shared, "dougbot-craft-x25519-v1", aad, 32));
  try {
    const decipher = createDecipheriv("aes-256-gcm", kek, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const key = Buffer.concat([decipher.update(enc), decipher.final()]);
    if (key.byteLength !== 32) {
      key.fill(0);
      throw new SealedBundleError("Unwrapped craft session key has invalid length");
    }
    return key;
  } catch (error) {
    if (error instanceof SealedBundleError) throw error;
    throw new SealedBundleError("Could not unwrap craft session key from relay");
  } finally {
    shared.fill(0);
    kek.fill(0);
  }
}
