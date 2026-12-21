import type { Executor } from "@dougbot/db";

/**
 * Parallel calls can request the same read or contribute rows to the same insert.
 * Close the group before dispatch so no caller can join a stale read, even during
 * a slow query. Transactions keep their own statement order.
 */
export function batchById<R, T = never>(dispatch: (db: Executor, orgId: string, id: string, items: T[]) => Promise<R>) {
  const batches = new WeakMap<Executor, Map<string, { items: T[]; done: Promise<R> }>>();
  return (db: Executor, orgId: string, id: string, ...items: T[]) => {
    if ("rollback" in db) return dispatch(db, orgId, id, items);
    let pending = batches.get(db);
    if (!pending) {
      pending = new Map();
      batches.set(db, pending);
    }
    const key = JSON.stringify([orgId, id]);
    const batch = pending.get(key);
    if (batch) {
      batch.items.push(...items);
      return batch.done;
    }
    const done = Promise.resolve().then(() => {
      pending.delete(key);
      return dispatch(db, orgId, id, items);
    });
    pending.set(key, { items, done });
    return done;
  };
}
