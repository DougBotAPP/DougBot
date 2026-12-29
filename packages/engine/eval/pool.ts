/**
 * Bounded-concurrency async mapper for manual eval harnesses.
 * Preserves input ordering in the returned array while running up to `concurrency` items in flight.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T, index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/** Parses `--concurrency <n>` (falling back to `EVAL_CONCURRENCY` or `fallback`), clamped to `>= 1`. */
export function parseConcurrencyArg(argv: readonly string[], fallback: number): number {
  const idx = argv.indexOf("--concurrency");
  const raw = idx >= 0 ? argv[idx + 1] : process.env.EVAL_CONCURRENCY;
  const parsed = raw !== undefined ? Number(raw) : fallback;
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : Math.max(1, Math.floor(fallback));
}
