/**
 * Maps `items` through `fn` with at most `concurrency` in-flight calls, preserving input order.
 * On rejection, no further items start; once in-flight calls settle, throws the earliest-index error.
 */
export async function pMap<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Number.isFinite(concurrency) ? Math.floor(concurrency) : 1, items.length));
  const out = new Array<R>(items.length);
  let next = 0;
  let firstErrIdx = Number.POSITIVE_INFINITY;
  let firstErr: unknown;
  const worker = async () => {
    while (firstErrIdx === Number.POSITIVE_INFINITY) {
      const idx = next++;
      if (idx >= items.length) return;
      try {
        out[idx] = await fn(items[idx] as T, idx);
      } catch (error) {
        if (idx < firstErrIdx) {
          firstErrIdx = idx;
          firstErr = error;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  if (firstErrIdx !== Number.POSITIVE_INFINITY) throw firstErr;
  return out;
}
