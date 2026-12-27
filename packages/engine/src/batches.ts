/** `fn` over `items`, at most `size` at a time, the results in order. */
export async function mapInBatches<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>) {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

/** `fn` over `items`, at most `limit` in flight at once (sliding window, no wave barrier), results in order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const n = items.length;
  if (n === 0) return [];
  const out = new Array<R>(n);
  const workers = Math.min(Math.max(1, Math.floor(limit)), n);
  let next = 0;
  let stopped = false;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (!stopped) {
        const i = next++;
        if (i >= n) return;
        try {
          out[i] = await fn(items[i] as T, i);
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    }),
  );
  return out;
}
