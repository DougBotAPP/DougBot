import type { PGliteOptions, QueryOptions, Results, Transaction } from "@electric-sql/pglite";
import { StatementCachePGlite } from "./pglite-statements";

/** Schedule the next immediate only after its predecessor settles. Otherwise simultaneous
 * queries all wake up in the same turn, starving timers and sockets. */
function turns() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = last.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(work);
    last = run.catch(() => undefined);
    return run;
  };
}

/** The built-in database and the in-memory performance benchmarks use the same queues. */
export class FairPGlite extends StatementCachePGlite {
  // Before startup completes, an early read must not queue ahead of the type queries it waits for.
  #inTurn = <T>(work: () => Promise<T>) => work();

  constructor(options?: PGliteOptions) {
    super(options);
    this.waitReady.then(
      () => {
        this.#inTurn = turns();
      },
      () => undefined,
    );
  }

  override query<T>(query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
    return this.#inTurn(() => super.query<T>(query, params, options));
  }

  override exec(query: string, options?: QueryOptions): Promise<Results[]> {
    return this.#inTurn(() => super.exec(query, options));
  }

  override transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.#inTurn(() =>
      super.transaction((tx) => {
        // The transaction holds the outer queue until commit or rollback.
        const next = turns();
        return callback(
          Object.create(tx, {
            query: { value: <R>(q: string, p?: unknown[], o?: QueryOptions) => next(() => tx.query<R>(q, p, o)) },
            sql: { value: <R>(s: TemplateStringsArray, ...p: unknown[]) => next(() => tx.sql<R>(s, ...p)) },
            exec: { value: (q: string, o?: QueryOptions) => next(() => tx.exec(q, o)) },
            rollback: { value: () => next(() => tx.rollback()) },
          }) as Transaction,
        );
      }),
    );
  }
}
