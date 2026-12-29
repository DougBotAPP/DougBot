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

/** One indexed read for parallel misses in one workspace. Each caller gets only the row for its own id. */
export function batchRows<R extends { id: string }>(
  load: (db: Executor, orgId: string, ids: string[]) => Promise<R[]>,
) {
  const read = batchById(async (db, orgId, _key, ids: string[]) => {
    const rows = await load(db, orgId, [...new Set(ids)]);
    return uniqueById(rows);
  });
  return async (db: Executor, orgId: string, id: string) => (await read(db, orgId, "", id)).get(id) ?? null;
}

/** A partitioned message id may match multiple rows. Never pick an arbitrary author or quote. */
export function uniqueById<R extends { id: string }>(rows: R[]) {
  const unique = new Map<string, R | null>();
  for (const row of rows) unique.set(row.id, unique.has(row.id) ? null : row);
  return unique;
}
