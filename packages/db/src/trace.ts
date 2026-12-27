import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Counts SQL statements per unit of work (a run, a request) without touching
 * call sites: Drizzle's logger increments the counter of the current async
 * context. Used for per-run breakdowns and for tests that bound round trips.
 */
export interface QueryTrace {
  count: number;
  /** A part of a traced unit (`countPart`): its statements count in the unit too. */
  parent?: QueryTrace;
}

let activeTraces = 0;
let stickyEnter = false;

/**
 * Tracks active traced scopes so `tracingLogger.logQuery()` and `currentQueryCount()` can skip
 * `AsyncLocalStorage.getStore()` on every untraced SQL statement (HTTP routes, outbox polls, workers).
 */
class TrackedQueryTrace extends AsyncLocalStorage<QueryTrace> {
  override run<R, TArgs extends unknown[]>(store: QueryTrace, callback: (...args: TArgs) => R, ...args: TArgs): R {
    activeTraces++;
    let pendingAsync = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeTraces--;
    };
    try {
      const result = super.run(store, callback, ...args);
      const then =
        result !== null && (typeof result === "object" || typeof result === "function")
          ? (result as { then?: unknown }).then
          : undefined;
      if (typeof then === "function") {
        // Attach both fulfillment and rejection handlers so our counter decrements without creating
        // an unhandled rejection while preserving the original promise returned to the caller.
        (result as PromiseLike<unknown>).then(release, release);
        pendingAsync = true;
      }
      return result;
    } finally {
      if (!pendingAsync) release();
    }
  }

  override enterWith(store: QueryTrace): void {
    // `enterWith` has no scoped exit boundary; keep the slow path enabled until `disable()`.
    if (!stickyEnter) {
      stickyEnter = true;
      activeTraces++;
    }
    super.enterWith(store);
  }

  override disable(): void {
    if (stickyEnter) {
      stickyEnter = false;
      activeTraces = Math.max(0, activeTraces - 1);
    }
    super.disable();
  }
}

export const queryTrace: AsyncLocalStorage<QueryTrace> = new TrackedQueryTrace();

/** Statements run by this process since start (tests compare before/after). */
export const queryTotals = { count: 0 };

export const tracingLogger = {
  logQuery() {
    queryTotals.count++;
    if (activeTraces === 0) return;
    for (let store = queryTrace.getStore(); store; store = store.parent) store.count++;
  },
};

/** Runs `fn` with a fresh counter; returns its result and how many statements it ran. */
export async function countQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const store: QueryTrace = { count: 0 };
  const result = await queryTrace.run(store, fn);
  return { result, queries: store.count };
}

/** Current count in this async context (0 outside a traced unit). */
export const currentQueryCount = () => (activeTraces > 0 ? (queryTrace.getStore()?.count ?? 0) : 0);

/**
 * Runs `fn` as a part of the current traced unit: its statements count in the unit as before, and on their own in the
 * part, so parts read in parallel each get theirs (`createProfiler().time`).
 */
export async function countPart<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const store: QueryTrace = { count: 0, parent: activeTraces > 0 ? queryTrace.getStore() : undefined };
  const result = await queryTrace.run(store, fn);
  return { result, queries: store.count };
}
