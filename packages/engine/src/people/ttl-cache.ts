/**
 * Zero-dependency bounded TTL/LRU cache for standalone people-register lookups so importing `people/register.ts`
 * does not pull in `../cache` and `@dougbot/adapters`.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expires: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly max = 5000,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): V | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expires < this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    if (this.entries.size > this.max >> 1) {
      this.entries.delete(key);
      this.entries.set(key, e);
    }
    return e.value;
  }

  set(key: string, value: V): void {
    const existed = this.entries.has(key);
    if (existed) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expires: this.now() + this.ttlMs });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
