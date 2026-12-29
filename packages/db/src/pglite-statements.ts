import {
  messages,
  PGlite,
  parse,
  protocol,
  type QueryOptions,
  type Results,
  type Transaction,
} from "@electric-sql/pglite";
import { query as queryTemplate } from "@electric-sql/pglite/template";

/**
 * PGlite keeping its statements (docs/adr/doug-0143-built-in-database-keeps-its-statements.md). PGlite sends every
 * query as Postgres's unnamed statement, which Postgres parses and plans again on each call; in WebAssembly, planning
 * the server's larger statements (a message's insert, a chat's page, an outbox claim, a member's permissions) costs
 * more than running them. Here a data statement (select, insert, update, delete, with, values) is prepared once under
 * a name and only bound and run on later calls, so Postgres plans it again for its first calls and then keeps one plan
 * when that plan costs no more (`plan_cache_mode` auto), as for any client's prepared statements. What a query
 * returns, the errors it throws and the types of its parameters and results are PGlite's own: the same protocol
 * steps as its `query`, fewer of them, read the same way.
 *
 * Both the built-in database (`openPglite`) and the tests' (`createTestDatabase`) run on it.
 */
export class StatementCachePGlite extends PGlite {
  /** The kept statements by their text, the least recently used first. */
  readonly #kept = new Map<string, Kept>();
  #named = 0;
  #recent?: Kept;
  /** A statement that may change a table's columns ran: the kept ones are closed before the next one runs. */
  #stale = false;
  #pendingChanges = 0;
  #schemaVersion = 0;

  override async query<T>(query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
    if (!this.#keeps(query, params, options)) return this.#plain(query, () => super.query<T>(query, params, options));
    await this._checkReady();
    // PGlite's own order: the transactions' turn, then the queries'.
    return this._runExclusiveTransaction(() =>
      this._runExclusiveQuery(() => this.#run<T>(query, params, options, false)),
    );
  }

  override exec(query: string, options?: QueryOptions): Promise<Results[]> {
    return this.#plain(query, () => super.exec(query, options));
  }

  override transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
    // The transaction's other members (rollback, closed, listen) stay its own, through the prototype.
    return super.transaction(async (tx) => {
      const version = this.#schemaVersion;
      try {
        return await callback(
          Object.create(tx, {
            query: { value: <R>(q: string, p?: unknown[], o?: QueryOptions) => this.#queryIn<R>(tx, q, p, o) },
            exec: { value: (q: string, o?: QueryOptions) => this.#plain(q, () => tx.exec(q, o)) },
            sql: {
              value: async <R>(s: TemplateStringsArray, ...p: unknown[]) => {
                const { query, params } = queryTemplate(s, ...p);
                return this.#queryIn<R>(tx, query, params);
              },
            },
          }) as Transaction,
        );
      } finally {
        // A plan prepared after DDL may describe columns that disappear at rollback or commit.
        if (version !== this.#schemaVersion) this.#stale = true;
      }
    });
  }

  /** How many statements are kept now (tests). */
  get keptStatements(): number {
    return this.#kept.size;
  }

  async #queryIn<T>(tx: Transaction, query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
    if (!this.#keeps(query, params, options)) return this.#plain(query, () => tx.query<T>(query, params, options));
    if (tx.closed) throw new Error("Transaction is closed");
    // Inside the transaction's turn, which it holds: only the queries' turn is taken, as its own `query` does.
    return this._runExclusiveQuery(() => this.#run<T>(query, params, options, true));
  }

  /** Whether this query can run as a kept statement. */
  #keeps(query: string, params?: unknown[], options?: QueryOptions): boolean {
    // Bind and Parse encode the number of values and type hints as unsigned 16-bit integers.
    if ((params?.length ?? 0) > 65535 || (options?.paramTypes?.length ?? 0) > 65535)
      throw new RangeError("PostgreSQL supports at most 65535 parameters in one statement");
    // Before PGlite is ready (its own first queries) and for files (`/dev/blob`), its own way.
    return (
      this.ready &&
      this.#pendingChanges === 0 &&
      options?.blob === undefined &&
      options?.paramTypes === undefined &&
      (this.#recent?.text === query || (KEPT.test(query) && !query.includes("/dev/blob")))
    );
  }

  // Mark at completion. An earlier queued read could consume a flag set only at submission.
  // Concurrent data calls go through PGlite while the schema may be changing.
  #plain<T>(query: string, run: () => Promise<T>): Promise<T> {
    if ((LEAVES_TABLES.test(query) || KEPT.test(query)) && !MORE_STATEMENTS.test(query)) return run();
    this.#pendingChanges++;
    return run().finally(() => {
      this.#pendingChanges--;
      this.#schemaVersion++;
      this.#stale = true;
    });
  }

  async #run<T>(
    query: string,
    params: unknown[] = [],
    options: QueryOptions | undefined,
    inTransaction: boolean,
  ): Promise<Results<T>> {
    let replies: Reply[];
    let statement = this.#stale ? undefined : this.#recent;
    try {
      if (statement?.text !== query) {
        statement = this.#stale ? undefined : this.#kept.get(query);
        if (statement) {
          this.#kept.delete(query);
          this.#kept.set(query, statement);
        }
      }
      if (!statement) statement = await this.#prepare(query, options);
      this.#recent = statement;
      try {
        replies = await this.#bindAndRun(statement, params, options);
      } catch (error) {
        if (!lost(error)) throw error;
        this.#recent = undefined;
        this.#kept.delete(query);
        // Any statement error aborts a transaction. Outside it we can prepare a missing plan again.
        if (inTransaction) throw error;
        statement = await this.#prepare(query, options);
        replies = await this.#bindAndRun(statement, params, options);
      }
    } catch (error) {
      if (error instanceof messages.DatabaseError) Object.assign(error, { query, params, queryOptions: options });
      throw error;
    }
    // A write is committed before custom decoders run, even if they throw.
    const done = replies.find((r) => r.name === "commandComplete");
    if (!(done instanceof messages.CommandCompleteMessage)) throw new Error("PGlite did not complete the statement");
    if (!inTransaction && (statement.writes || !done.text.startsWith("SELECT "))) await this.syncToFs();
    const parsers = options?.parsers ? Object.assign(Object.create(this.parsers), options.parsers) : this.parsers;
    return parse.parseResults(replies, parsers, { rowMode: options?.rowMode })[0] as Results<T>;
  }

  async #prepare(query: string, options?: QueryOptions): Promise<Kept> {
    this.#recent = undefined;
    const closing: Uint8Array[] = [];
    if (this.#stale) {
      for (const old of this.#kept.values()) closing.push(protocol.serialize.close({ type: "S", name: old.name }));
      this.#kept.clear();
      this.#stale = false;
    }
    for (const [text, old] of this.#kept) {
      if (this.#kept.size < KEPT_STATEMENTS) break;
      this.#kept.delete(text);
      closing.push(protocol.serialize.close({ type: "S", name: old.name }));
    }
    const name = `dougbot_statement_${++this.#named}`;
    let described: Reply[];
    try {
      described = await this.execProtocolStream(
        Buffer.concat([
          ...closing,
          protocol.serialize.parse({ name, text: query }),
          protocol.serialize.describe({ type: "S", name }),
        ]),
        { syncToFs: false, onNotice: options?.onNotice },
      );
    } catch (error) {
      // As PGlite does after a failed step, a Sync ends the exchange; then the statement goes, if it was made.
      await this.execProtocolStream(Buffer.concat([SYNC, protocol.serialize.close({ type: "S", name }), SYNC]), {
        syncToFs: false,
      });
      throw error;
    }
    const statement: Kept = {
      name,
      text: query,
      writes: WRITE_HINT.test(query),
      types: parse.parseDescribeStatementResults(described),
      description: described.find((r) => r.name === "rowDescription"),
    };
    this.#kept.set(query, statement);
    return statement;
  }

  /** All result columns are text format. Describe the statement once and reuse its fields on later binds. */
  async #bindAndRun(statement: Kept, params: unknown[], options: QueryOptions | undefined) {
    const notices = { syncToFs: false, onNotice: options?.onNotice };
    // Send an arity mismatch unnamed so Postgres reports the same error as PGlite.
    if (params.length !== statement.types.length) {
      const values = this.#values(statement.types, params, options);
      return this.execProtocolStream(
        Buffer.concat([
          protocol.serialize.parse({ text: statement.text }),
          protocol.serialize.bind({ values }),
          DESCRIBE_PORTAL,
          EXECUTE,
          SYNC,
        ]),
        notices,
      );
    }
    // A parameterless bind has identical bytes for the lifetime of the prepared statement.
    let request = statement.unbound;
    if (!request) {
      const values = this.#values(statement.types, params, options);
      request = Buffer.concat([protocol.serialize.bind({ statement: statement.name, values }), EXECUTE, SYNC]);
      if (statement.types.length === 0) statement.unbound = request;
    }
    const replies = await this.execProtocolStream(request, notices);
    if (statement.description) replies.unshift(statement.description);
    return replies;
  }

  /** Each value as PGlite's `query` sends it: by its parameter's type, the query's serializer before the database's. */
  #values(types: number[], params: unknown[], options: QueryOptions | undefined) {
    return params.map((param, i) => {
      if (param === null || param === undefined) return null;
      const oid = types[i] as number;
      const serialize = options?.serializers?.[oid] ?? this.serializers[oid];
      return serialize ? serialize(param) : (param as { toString(): string }).toString();
    });
  }
}

/** Statements kept at most; past it, the least recently used is closed for the next one. */
export const KEPT_STATEMENTS = 800;

interface Kept {
  text: string;
  name: string;
  writes: boolean;
  unbound?: Uint8Array;
  /** Its parameters' types, as Postgres described them when it was prepared. */
  types: number[];
  description: Reply | undefined;
}

type Reply = Awaited<ReturnType<PGlite["execProtocolStream"]>>[number];

/** Blanks, comments and opening parentheses (a union's first part) before a statement's first word. */
const LEAD = String.raw`^(?:\s|--[^\n]*(?:\n|$)|/\*[\s\S]*?\*/|\()*`;
/** Data statements: the ones kept. */
const KEPT = new RegExp(`${LEAD}(?:select|insert|update|delete|with|values)\\b`, "i");
/** Statements that change no table's columns: they leave the kept statements as they are. */
const LEAVES_TABLES = new RegExp(
  `${LEAD}(?:begin|start|commit|end|savepoint|release|set|reset|show|listen|unlisten|notify|lock|analyze|analyse|vacuum)\\b`,
  "i",
);
/** A second statement after the first (`exec` runs several). */
const MORE_STATEMENTS = /;\s*\S/;

/** Keywords that can mutate database state even when a statement's CommandComplete tag is `SELECT` (data-modifying CTEs, sequences). */
const WRITE_HINT = /\b(?:insert|update|delete|merge|copy|nextval|setval|into)\b/i;

const SYNC = protocol.serialize.sync();
const DESCRIBE_PORTAL = protocol.serialize.describe({ type: "P" });
const EXECUTE = protocol.serialize.execute({});

/** A kept statement that is gone, or whose result's columns changed since it was prepared. */
const lost = (error: unknown) =>
  error instanceof messages.DatabaseError &&
  (error.code === "26000" || (error.code === "0A000" && error.message === "cached plan must not change result type"));
