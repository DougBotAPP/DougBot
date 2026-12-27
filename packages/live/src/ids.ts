import { getRandomValues } from "lib0/webcrypto";

const CHARS: readonly string[] = Array.from("0123456789abcdefghijklmnopqrstuvwxyz");
/** Five base-36 digits come out of each 32-bit draw. */
const FIVE_DIGITS = 36 ** 5;
/** The largest multiple of 36^5 under 2^32: a draw at or above it is drawn again, so every digit is equally likely. */
const FAIR_LIMIT = Math.floor(2 ** 32 / FIVE_DIGITS) * FIVE_DIGITS;

const POOL_SIZE = 256;
const pool = new Uint32Array(POOL_SIZE);
let poolIndex = POOL_SIZE;

function nextFair(): number {
  for (;;) {
    if (poolIndex >= POOL_SIZE) {
      getRandomValues(pool);
      poolIndex = 0;
    }
    const draw = pool[poolIndex++] as number;
    if (draw < FAIR_LIMIT) return draw;
  }
}

/**
 * A new id for a sheet, row, column, slide, element or shape (ADR 0196 §2): 10 characters of [0-9a-z] from lib0's
 * crypto-backed randomness, which works on the server, the web and the phone (Hermes, through the Metro alias of
 * `lib0/webcrypto`). 36^10 ids make a collision between two people adding rows at once vanishingly unlikely.
 */
export function newId(): string {
  let a = nextFair() % FIVE_DIGITS;
  const c0 = CHARS[a % 36] as string;
  a = (a / 36) | 0;
  const c1 = CHARS[a % 36] as string;
  a = (a / 36) | 0;
  const c2 = CHARS[a % 36] as string;
  a = (a / 36) | 0;
  const c3 = CHARS[a % 36] as string;
  a = (a / 36) | 0;
  const c4 = CHARS[a] as string;

  let b = nextFair() % FIVE_DIGITS;
  const c5 = CHARS[b % 36] as string;
  b = (b / 36) | 0;
  const c6 = CHARS[b % 36] as string;
  b = (b / 36) | 0;
  const c7 = CHARS[b % 36] as string;
  b = (b / 36) | 0;
  const c8 = CHARS[b % 36] as string;
  b = (b / 36) | 0;
  const c9 = CHARS[b] as string;

  return c0 + c1 + c2 + c3 + c4 + c5 + c6 + c7 + c8 + c9;
}

/** Whether `value` looks like an id `newId` makes. */
export function isNewId(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 10) return false;
  for (let i = 0; i < 10; i++) {
    const c = value.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 122))) return false;
  }
  return true;
}
