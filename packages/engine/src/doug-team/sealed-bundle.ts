import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gunzipSync, gzipSync } from "node:zlib";
import { type DougTeamTexts, textsOfBundle } from "./texts";

const gunzipAsync = promisify(gunzip);

/**
 * The Doug team's texts sealed (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): the bundle
 * (`{ agents, skills, skillFiles? }`) as JSON, gzipped and encrypted with AES-256-GCM, so the published image can carry
 * the house craft without carrying it readable. The server opens it in memory at boot with `DOUG_TEAM_TEXTS_KEY`, or
 * with the key DougBot's wallet relay hands a registered installation; nothing opened is written anywhere.
 *
 *   [magic "DOUGCRAFT1", 10 bytes][version 0x01][iv, 12 bytes][GCM tag, 16 bytes][ciphertext]
 *
 * The magic is also the cipher's additional data, so a header changed in place fails like the content would. Node's
 * modules and `texts.ts` only: the image's build runs it before anything is installed.
 */

export const SEALED_MAGIC = "DOUGCRAFT1";
export const SEALED_VERSION = 1;

const MAGIC = Buffer.from(SEALED_MAGIC, "ascii");
const AAD = MAGIC;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + 1 + IV_BYTES + TAG_BYTES;
/** The most a sealed bundle may grow to once opened: far above the whole team's texts, far below a zip bomb. */
const MAX_OPENED_BYTES = 64 * 1024 * 1024;

/** Why a sealed bundle could not be opened. Its message never quotes the bytes, opened or not. */
export class SealedBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealedBundleError";
  }
}

/**
 * The 32-byte key a sealed bundle is encrypted with, from what an operator holds: raw bytes, 64 hex characters, or any
 * other text (a passphrase or a base64 key) as its UTF-8 bytes. Whatever came in goes through HKDF-SHA-256 with this
 * format's own salt and label, so the same input never keys anything else.
 */
export function normalizeCraftKey(keyInput: string | Uint8Array): Buffer {
  let raw: Buffer;
  if (typeof keyInput === "string") {
    const text = keyInput.trim();
    if (!text) throw new SealedBundleError("The house craft key is empty");
    raw = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "utf8");
  } else {
    if (keyInput.byteLength === 0) throw new SealedBundleError("The house craft key is empty");
    raw = Buffer.from(keyInput.buffer, keyInput.byteOffset, keyInput.byteLength);
  }
  return Buffer.from(hkdfSync("sha256", raw, "dougbot-craft-v1", "dougbot:house-material:v1", 32));
}

/** Seals a bundle of the texts: checked first (`textsOfBundle`), so what is sealed is what a server can read. */
export function sealHouseBundle(bundle: DougTeamTexts, keyInput: string | Uint8Array): Buffer {
  const texts = textsOfBundle(bundle);
  const key = normalizeCraftKey(keyInput);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(AAD);
  const plain = gzipSync(Buffer.from(JSON.stringify(texts), "utf8"));
  const ciphertext = cipher.update(plain);
  const tail = cipher.final();
  const tag = cipher.getAuthTag();
  const out = Buffer.allocUnsafe(HEADER_BYTES + ciphertext.byteLength + tail.byteLength);
  MAGIC.copy(out, 0);
  out[MAGIC.length] = SEALED_VERSION;
  iv.copy(out, MAGIC.length + 1);
  tag.copy(out, MAGIC.length + 1 + IV_BYTES);
  ciphertext.copy(out, HEADER_BYTES);
  if (tail.byteLength > 0) tail.copy(out, HEADER_BYTES + ciphertext.byteLength);
  return out;
}

/** Whether bytes are a sealed bundle: they start with the format's magic. */
export function isSealedBundle(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MAGIC.length) return false;
  return Buffer.from(bytes.buffer, bytes.byteOffset, MAGIC.length).equals(MAGIC);
}

function decryptHouseBundle(bytes: Uint8Array, keyInput: string | Uint8Array): Buffer {
  const all = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!isSealedBundle(all)) throw new SealedBundleError("Not a sealed house craft bundle");
  if (all.byteLength <= HEADER_BYTES) throw new SealedBundleError("The sealed house craft bundle is cut short");
  const version = all[MAGIC.length];
  if (version !== SEALED_VERSION)
    throw new SealedBundleError(`The sealed house craft bundle is of version ${version}, not ${SEALED_VERSION}`);
  const key = normalizeCraftKey(keyInput);
  const ivAt = MAGIC.length + 1;
  const iv = all.subarray(ivAt, ivAt + IV_BYTES);
  const tag = all.subarray(ivAt + IV_BYTES, HEADER_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plain = decipher.update(all.subarray(HEADER_BYTES));
    const tail = decipher.final();
    return tail.byteLength === 0 ? plain : Buffer.concat([plain, tail]);
  } catch {
    throw new SealedBundleError("The sealed house craft bundle could not be opened: wrong key, or changed or broken");
  }
}

function parseOpenedBundle(unzipped: Buffer): DougTeamTexts {
  let value: unknown;
  try {
    value = JSON.parse(unzipped.toString("utf8"));
  } catch {
    throw new SealedBundleError("The sealed house craft bundle opened, but its content is broken");
  }
  try {
    return textsOfBundle(value);
  } catch {
    throw new SealedBundleError("The sealed house craft bundle opened, but it is not a bundle of the texts");
  }
}

/**
 * Opens a sealed bundle in memory. A wrong key, a changed byte or a broken payload is a `SealedBundleError` and
 * nothing else: the texts are opened whole and checked, or not at all.
 */
export function openHouseBundle(bytes: Uint8Array, keyInput: string | Uint8Array): DougTeamTexts {
  const plain = decryptHouseBundle(bytes, keyInput);
  let unzipped: Buffer;
  try {
    unzipped = gunzipSync(plain, { maxOutputLength: MAX_OPENED_BYTES });
  } catch {
    throw new SealedBundleError("The sealed house craft bundle opened, but its content is broken");
  }
  return parseOpenedBundle(unzipped);
}

/** Async variant of `openHouseBundle` that runs gunzip off the main event loop. */
export async function openHouseBundleAsync(bytes: Uint8Array, keyInput: string | Uint8Array): Promise<DougTeamTexts> {
  const plain = decryptHouseBundle(bytes, keyInput);
  let unzipped: Buffer;
  try {
    unzipped = (await gunzipAsync(plain, { maxOutputLength: MAX_OPENED_BYTES })) as Buffer;
  } catch {
    throw new SealedBundleError("The sealed house craft bundle opened, but its content is broken");
  }
  return parseOpenedBundle(unzipped);
}
