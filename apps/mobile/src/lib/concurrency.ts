/**
 * Bounded-concurrency async runners for multi-item mobile operations (batch member adds, AI account linking,
 * delivery-kit gallery downloads). Pure JS with zero React Native imports so tests can exercise them directly.
 */

/**
 * Runs `task` over `items` with at most `limit` in flight at once, preserving result order (`out[i]` matches
 * `items[i]`). Rejects on the first failure without launching further items.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: cap }, async () => {
      while (!failed) {
        const i = next++;
        if (i >= items.length) return;
        try {
          out[i] = await task(items[i] as T, i);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    }),
  );
  return out;
}

/**
 * Pipelines a bounded-concurrency `prepare` step (e.g. downloading files with concurrency 6) into a strictly
 * sequential, index-ordered `commit` step (e.g. `MediaLibrary.Asset.create` so gallery photos land in exact
 * delivery order `0, 1, 2, ...`). Errors in either stage are isolated per item and reported via `onResult`.
 */
export async function pipelineOrdered<T, P>(
  items: readonly T[],
  limit: number,
  prepare: (item: T, index: number) => Promise<P>,
  commit: (prepared: P, item: T, index: number) => Promise<void>,
  onResult?: (ok: boolean, index: number) => void,
): Promise<{ succeeded: number; failed: number }> {
  if (items.length === 0) return { succeeded: 0, failed: 0 };
  const cap = Math.max(1, Math.min(limit, items.length));
  type Slot = { ok: true; value: P } | { ok: false };
  const ready = new Map<number, Slot>();
  let nextPrepare = 0;
  let nextCommit = 0;
  let succeeded = 0;
  let failed = 0;
  let wakeCommit: (() => void) | null = null;
  let wakePrepare: (() => void) | null = null;

  const notifyCommit = () => {
    const fn = wakeCommit;
    wakeCommit = null;
    fn?.();
  };
  const notifyPrepare = () => {
    const fn = wakePrepare;
    wakePrepare = null;
    fn?.();
  };

  // Producers: bound both active downloads and buffered prepared items to `cap` so temp cache usage stays small.
  const workers = Array.from({ length: cap }, async () => {
    for (;;) {
      while (nextPrepare - nextCommit >= cap && nextPrepare < items.length) {
        await new Promise<void>((resolve) => {
          const prev = wakePrepare;
          wakePrepare = () => {
            prev?.();
            resolve();
          };
        });
      }
      const i = nextPrepare++;
      if (i >= items.length) return;
      try {
        const value = await prepare(items[i] as T, i);
        ready.set(i, { ok: true, value });
      } catch {
        ready.set(i, { ok: false });
      }
      notifyCommit();
    }
  });

  // Single ordered consumer: commits strictly 0, 1, 2, ..., items.length - 1.
  const consumer = (async () => {
    while (nextCommit < items.length) {
      const slot = ready.get(nextCommit);
      if (!slot) {
        await new Promise<void>((resolve) => {
          wakeCommit = resolve;
        });
        continue;
      }
      const i = nextCommit;
      ready.delete(i);
      let ok = false;
      if (slot.ok) {
        try {
          await commit(slot.value, items[i] as T, i);
          ok = true;
        } catch {
          ok = false;
        }
      }
      if (ok) succeeded++;
      else failed++;
      nextCommit++;
      notifyPrepare();
      onResult?.(ok, i);
    }
  })();

  await Promise.all([...workers, consumer]);
  return { succeeded, failed };
}
