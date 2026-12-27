/**
 * Runs `fn` over `items` with at most `concurrency` promises in flight at once, returning results in input order.
 * If `fn` throws, workers stop claiming further items and the error rejects from `Promise.all` (callers that need
 * per-item error isolation handle errors inside `fn`).
 */
export async function pMap<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const out = new Array<R>(items.length);
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped) {
      const index = next++;
      if (index >= items.length) return;
      try {
        out[index] = await fn(items[index] as T, index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return out;
}
