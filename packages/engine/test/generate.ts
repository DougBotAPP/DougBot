/**
 * Generated cases for property tests, the same on every run. A case's `size` grows from 1 to 100, so the first one to
 * fail is among the smallest that do, and its number is in the error: `forAll(1, …, 37)` runs only case 37.
 */
export class Gen {
  private state: number;
  constructor(
    seed: number,
    /** How large this case may be, from 1 to 100. */
    readonly size: number,
  ) {
    this.state = Math.imul(seed, 0x9e3779b1) >>> 0;
  }
  /** From 0 up to, never at, 1 (mulberry32). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }
  /** A whole number from `min` to `max`, both included. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  bool(chance = 0.5): boolean {
    return this.next() < chance;
  }
  pick<T>(from: readonly T[]): T {
    if (from.length === 0) throw Error("nothing to pick from");
    return from[this.int(0, from.length - 1)] as T;
  }
  /** Up to `max` values, fewer in the small cases. */
  list<T>(max: number, make: (i: number) => T, min = 0): T[] {
    const most = Math.max(min, Math.ceil((max * this.size) / 100));
    return Array.from({ length: this.int(min, most) }, (_, i) => make(i));
  }
  shuffle<T>(values: readonly T[]): T[] {
    const out = [...values];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  }
}

function failed(seed: number, cause: unknown): Error {
  const said = cause instanceof Error ? cause.message : String(cause);
  return new Error(`Case ${seed}: ${said}`, { cause });
}

const caseOf = (seed: number, cases: number) =>
  new Gen(seed, Math.max(1, Math.min(100, Math.ceil((seed * 100) / cases))));

/** Runs `property` on `cases` generated cases, and only on `only` when one is given. */
export function forAll(cases: number, property: (g: Gen) => void, only?: number): void {
  for (let seed = only ?? 1; seed <= (only ?? cases); seed++) {
    try {
      property(caseOf(seed, Math.max(cases, only ?? 0)));
    } catch (e) {
      throw failed(seed, e);
    }
  }
}

/** `forAll` for a property that waits. */
export async function forAllAsync(cases: number, property: (g: Gen) => Promise<void>, only?: number): Promise<void> {
  for (let seed = only ?? 1; seed <= (only ?? cases); seed++) {
    try {
      await property(caseOf(seed, Math.max(cases, only ?? 0)));
    } catch (e) {
      throw failed(seed, e);
    }
  }
}
