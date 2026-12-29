import { pbkdf2, pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { PIN_LENGTH, type StoredPinRecord } from "./types";

/**
 * Pure PIN validation, PBKDF2-HMAC-SHA256 hashing with per-PIN random salt, constant-time verification and
 * stepped lockout policy. Runs on audited `@noble/hashes` (same stack as `src/lib/secret-seal.ts`) so the PIN
 * is never stored in plaintext and never blocks the UI thread on Hermes.
 */

export const PIN_PBKDF2_ITERATIONS = 50_000;
export const PIN_SALT_BYTES = 16;
export const PIN_KEY_BYTES = 32;
const PIN_DOMAIN = "dougbot:app-lock:pin:v1:";
const PIN_REGEX = new RegExp(`^\\d{${PIN_LENGTH}}$`);
const HEX_REGEX = /^[0-9a-f]+$/;

/** Number of consecutive wrong PIN entries before the first cooldown starts. */
export const MAX_PIN_ATTEMPTS_BEFORE_LOCKOUT = 5;

/** Stepped cooldowns after 5, 6, 7 and 8+ consecutive failures. */
export const LOCKOUT_DURATIONS_MS = [30_000, 60_000, 300_000, 900_000] as const;

export function isValidPin(pin: string): boolean {
  return PIN_REGEX.test(pin);
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function fromHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !HEX_REGEX.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Constant-time equality over equal-length byte arrays. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** Optional async native PBKDF2-HMAC-SHA256 deriver; returning null or throwing falls back to `@noble/hashes`. */
export type Pbkdf2DeriveFn = (
  password: string,
  salt: Uint8Array,
  iterations: number,
  keyBytes: number,
) => Promise<Uint8Array | null>;

function pinPassword(pin: string): string {
  return `${PIN_DOMAIN}${pin}`;
}

function pinInput(pin: string): Uint8Array {
  return new TextEncoder().encode(pinPassword(pin));
}

async function derivePinKeyAsync(
  pin: string,
  salt: Uint8Array,
  iterations: number,
  keyBytes: number,
  deriveKey?: Pbkdf2DeriveFn,
): Promise<Uint8Array> {
  if (deriveKey) {
    try {
      const native = await deriveKey(pinPassword(pin), salt, iterations, keyBytes);
      if (native && native.length === keyBytes) return native;
    } catch {
      // Fall back to pure-JS `@noble/hashes` (e.g. Android < API 26 or unlinked native module).
    }
  }
  return pbkdf2Async(sha256, pinInput(pin), salt, {
    c: iterations,
    dkLen: keyBytes,
    asyncTick: 8,
  });
}

/** Synchronous PBKDF2-HMAC-SHA256 PIN hashing with injected random source (deterministic in tests). */
export function hashPinWith(
  randomBytes: (size: number) => Uint8Array,
  pin: string,
  iterations = PIN_PBKDF2_ITERATIONS,
): StoredPinRecord {
  if (!isValidPin(pin)) throw new Error("invalid_pin");
  const salt = randomBytes(PIN_SALT_BYTES);
  const derived = pbkdf2(sha256, pinInput(pin), salt, { c: iterations, dkLen: PIN_KEY_BYTES });
  return {
    v: 1,
    salt: toHex(salt),
    hash: toHex(derived),
    iterations,
    failedAttempts: 0,
    lockoutUntil: null,
  };
}

/** Non-blocking PBKDF2-HMAC-SHA256 PIN hashing using native crypto when available, else yielding `@noble/hashes`. */
export async function hashPinAsyncWith(
  randomBytes: (size: number) => Uint8Array,
  pin: string,
  iterations = PIN_PBKDF2_ITERATIONS,
  deriveKey?: Pbkdf2DeriveFn,
): Promise<StoredPinRecord> {
  if (!isValidPin(pin)) throw new Error("invalid_pin");
  const salt = randomBytes(PIN_SALT_BYTES);
  const derived = await derivePinKeyAsync(pin, salt, iterations, PIN_KEY_BYTES, deriveKey);
  return {
    v: 1,
    salt: toHex(salt),
    hash: toHex(derived),
    iterations,
    failedAttempts: 0,
    lockoutUntil: null,
  };
}

export function verifyPinHash(record: StoredPinRecord, pin: string): boolean {
  if (!isValidPin(pin)) return false;
  const salt = fromHex(record.salt);
  const expected = fromHex(record.hash);
  if (!salt || !expected || record.iterations < 1) return false;
  const derived = pbkdf2(sha256, pinInput(pin), salt, { c: record.iterations, dkLen: expected.length });
  return constantTimeEqual(derived, expected);
}

export async function verifyPinHashAsync(
  record: StoredPinRecord,
  pin: string,
  deriveKey?: Pbkdf2DeriveFn,
): Promise<boolean> {
  if (!isValidPin(pin)) return false;
  const salt = fromHex(record.salt);
  const expected = fromHex(record.hash);
  if (!salt || !expected || record.iterations < 1) return false;
  const derived = await derivePinKeyAsync(pin, salt, record.iterations, expected.length, deriveKey);
  return constantTimeEqual(derived, expected);
}

export function lockoutDurationForAttempts(failedAttempts: number): number {
  if (failedAttempts < MAX_PIN_ATTEMPTS_BEFORE_LOCKOUT) return 0;
  const step = Math.min(failedAttempts - MAX_PIN_ATTEMPTS_BEFORE_LOCKOUT, LOCKOUT_DURATIONS_MS.length - 1);
  return LOCKOUT_DURATIONS_MS[step] ?? LOCKOUT_DURATIONS_MS[LOCKOUT_DURATIONS_MS.length - 1];
}

export function lockoutRemainingMs(record: StoredPinRecord, now: number): number {
  if (record.lockoutUntil === null) return 0;
  return Math.max(0, record.lockoutUntil - now);
}

export interface PinAttemptOutcome {
  ok: boolean;
  lockedOut: boolean;
  nextRecord: StoredPinRecord;
  lockoutRemainingMs: number;
  attemptsUntilLockout: number;
}

/**
 * Applies a PIN verification result to the stored attempt counter and cooldown window.
 * Callers must check `lockoutRemainingMs(record, now)` before verifying; if still locked out,
 * this returns `{ ok: false, lockedOut: true }` without resetting the active timer.
 */
export function applyPinAttempt(record: StoredPinRecord, matched: boolean, now: number): PinAttemptOutcome {
  const activeLockout = lockoutRemainingMs(record, now);
  if (activeLockout > 0) {
    return {
      ok: false,
      lockedOut: true,
      nextRecord: record,
      lockoutRemainingMs: activeLockout,
      attemptsUntilLockout: 0,
    };
  }
  if (matched) {
    const nextRecord: StoredPinRecord = { ...record, failedAttempts: 0, lockoutUntil: null };
    return {
      ok: true,
      lockedOut: false,
      nextRecord,
      lockoutRemainingMs: 0,
      attemptsUntilLockout: MAX_PIN_ATTEMPTS_BEFORE_LOCKOUT,
    };
  }
  const failedAttempts = record.failedAttempts + 1;
  const duration = lockoutDurationForAttempts(failedAttempts);
  const lockoutUntil = duration > 0 ? now + duration : null;
  const nextRecord: StoredPinRecord = { ...record, failedAttempts, lockoutUntil };
  return {
    ok: false,
    lockedOut: duration > 0,
    nextRecord,
    lockoutRemainingMs: duration,
    attemptsUntilLockout: Math.max(0, MAX_PIN_ATTEMPTS_BEFORE_LOCKOUT - failedAttempts),
  };
}

export function parsePinRecord(raw: string | null): StoredPinRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredPinRecord> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.v !== 1) return null;
    if (typeof parsed.salt !== "string" || !fromHex(parsed.salt)) return null;
    if (typeof parsed.hash !== "string" || !fromHex(parsed.hash)) return null;
    if (typeof parsed.iterations !== "number" || !Number.isInteger(parsed.iterations) || parsed.iterations < 1) {
      return null;
    }
    const failedAttempts =
      typeof parsed.failedAttempts === "number" && Number.isInteger(parsed.failedAttempts) && parsed.failedAttempts >= 0
        ? parsed.failedAttempts
        : 0;
    const lockoutUntil =
      typeof parsed.lockoutUntil === "number" && Number.isFinite(parsed.lockoutUntil) ? parsed.lockoutUntil : null;
    return {
      v: 1,
      salt: parsed.salt,
      hash: parsed.hash,
      iterations: parsed.iterations,
      failedAttempts,
      lockoutUntil,
    };
  } catch {
    return null;
  }
}

export function serializePinRecord(record: StoredPinRecord): string {
  return JSON.stringify(record);
}
