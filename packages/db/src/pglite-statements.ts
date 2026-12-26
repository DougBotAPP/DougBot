import {
  messages,
  PGlite,
  parse,
  protocol,
  type QueryOptions,
  type Results,
  type Transaction,
  types,
} from "@electric-sql/pglite";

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
  /** A statement that may change a table's columns ran: the kept ones are closed before the next one runs. */
  #stale = false;

  override async query<T>(query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
    if (!this.#keeps(query, options)) return super.query<T>(query, params, options);
    await this._checkReady();
    // PGlite's own order: the transactions' turn, then the queries'.
    return this._runExclusiveTransaction(() =>
      this._runExclusiveQuery(() => this.#run<T>(query, params, options, false)),
    );
  }

  override exec(query: string, options?: QueryOptions): Promise<Results[]> {
    this.#marks(query);
    return super.exec(query, options);
  }

  override transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
    // The transaction's other members (rollback, closed, listen) stay its own, through the prototype.
    return super.transaction((tx) =>
      callback(
        Object.create(tx, {
          query: {
            value: <R>(q: string, p?: unknown[], o?: QueryOptions) => this.#queryIn<R>(tx, q, p, o),
          },
          exec: {
            value: (q: string, o?: QueryOptions) => {
              this.#marks(q);
              return tx.exec(q, o);
            },
          },
        }) as Transaction,
      ),
    );
  }

  /** How many statements are kept now (tests). */
  get keptStatements(): number {
    return this.#kept.size;
  }

  async #queryIn<T>(tx: Transaction, query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
    if (!this.#keeps(query, options)) return tx.query<T>(query, params, options);
    if (tx.closed) throw new Error("Transaction is closed");
    // Inside the transaction's turn, which it holds: only the queries' turn is taken, as its own `query` does.
    return this._runExclusiveQuery(() => this.#run<T>(query, params, options, true));
  }

  /** Whether `query` runs as a kept statement; one that may change a table marks the kept ones stale. */
  #keeps(query: string, options?: QueryOptions): boolean {
    if (!KEPT.test(query)) {
      this.#marks(query);
      return false;
    }
    // Before PGlite is ready (its own first queries) and for files (`/dev/blob`), its own way.
    return (
      this.ready && options?.blob === undefined && options?.paramTypes === undefined && !query.includes("/dev/blob")
    );
  }

  /**
   * After a statement that may change a table, a kept statement could return other columns than when it was prepared,
   * which Postgres refuses ("cached plan must not change result type"): every kept statement is closed first.
   */
  #marks(statements: string) {
    if (!(LEAVES_TABLES.test(statements) && !MORE_STATEMENTS.test(statements))) this.#stale = true;
  }

  async #run<T>(
    query: string,
    params: unknown[] = [],
    options: QueryOptions | undefined,
    inTransaction: boolean,
  ): Promise<Results<T>> {
    let executed: Executed;
    try {
      executed = await this.#execute(query, params, options, inTransaction);
    } catch (error) {
      // As PGlite's `query` throws it (`makePGliteError`).
      if (error instanceof messages.DatabaseError) Object.assign(error, { query, params, queryOptions: options });
      throw error;
    }
    const result = resultOf<T>(executed.replies, this.parsers, options, executed.statement);
    if (!inTransaction && !(result.command === "SELECT" && !WRITE_HINT.test(query))) await this.syncToFs();
    return result;
  }

  async #execute(
    query: string,
    params: unknown[],
    options: QueryOptions | undefined,
    inTransaction: boolean,
  ): Promise<Executed> {
    const notices = { syncToFs: false, onNotice: options?.onNotice };
    const kept = this.#stale ? undefined : this.#kept.get(query);
    if (kept) {
      this.#kept.delete(query);
      this.#kept.set(query, kept);
      if (params.length !== kept.types.length) return { replies: await this.#unnamed(query, params, options) };
      try {
        return {
          replies: await this.execProtocolStream(this.#bindAndRun(kept, params, options), notices),
          statement: kept,
        };
      } catch (error) {
        if (!lost(error)) throw error;
        // It went away or its columns changed under it, which nothing here did: it is prepared again, as PGlite would
        // have parsed it. In a transaction, the transaction failed with it, as any error fails one.
        this.#kept.delete(query);
        if (inTransaction) throw error;
      }
    }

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
        joined([
          ...closing,
          protocol.serialize.parse({ name, text: query }),
          protocol.serialize.describe({ type: "S", name }),
        ]),
        notices,
      );
    } catch (error) {
      // As PGlite does after a failed step, a Sync ends the exchange; then the statement goes, if it was made.
      await this.execProtocolStream(joined([SYNC, protocol.serialize.close({ type: "S", name }), SYNC]), {
        syncToFs: false,
      });
      throw error;
    }
    const statement = describeOf(name, described);
    this.#kept.set(query, statement);
    if (params.length !== statement.types.length) return { replies: await this.#unnamed(query, params, options) };
    return {
      replies: await this.execProtocolStream(this.#bindAndRun(statement, params, options), notices),
      statement,
    };
  }

  /**
   * PGlite's own steps, on the unnamed statement: for a call whose values don't match its statement's parameters, so
   * that its error is word for word PGlite's (Postgres names the statement in it).
   */
  async #unnamed(query: string, params: unknown[], options: QueryOptions | undefined): Promise<Reply[]> {
    const notices = { syncToFs: false, onNotice: options?.onNotice };
    const replies: Reply[] = [];
    try {
      replies.push(...(await this.execProtocolStream(protocol.serialize.parse({ text: query }), notices)));
      const types = parse.parseDescribeStatementResults(
        await this.execProtocolStream(protocol.serialize.describe({ type: "S" }), notices),
      );
      const values = this.#values(types, params, options);
      replies.push(...(await this.execProtocolStream(protocol.serialize.bind({ values }), notices)));
      replies.push(...(await this.execProtocolStream(DESCRIBE_PORTAL, notices)));
      replies.push(...(await this.execProtocolStream(EXECUTE, notices)));
    } finally {
      replies.push(...(await this.execProtocolStream(SYNC, notices)));
    }
    return replies;
  }

  /** Bind, execute and sync, in one message: result column metadata was cached from `Describe Statement`. */
  #bindAndRun(statement: Kept, params: unknown[], options: QueryOptions | undefined): Uint8Array {
    const values = params.length === 0 ? EMPTY_VALUES : this.#values(statement.types, params, options);
    return joined([protocol.serialize.bind({ statement: statement.name, values }), EXECUTE_SYNC]);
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
export const KEPT_STATEMENTS = 400;

interface Kept {
  name: string;
  /** Its parameters' types, as Postgres described them when it was prepared. */
  types: number[];
  /** Its result columns, as Postgres described them when it was prepared (empty on NoData). */
  fields: { name: string; dataTypeID: number }[];
  fieldNames: string[];
  fieldTypes: number[];
}

interface Executed {
  replies: Reply[];
  statement?: Kept;
}

type Reply = Awaited<ReturnType<PGlite["execProtocolStream"]>>[number];
type Parsers = PGlite["parsers"];
type TypeParser = (value: string, typeId: number) => unknown;

const EMPTY_VALUES: (string | null)[] = [];
const EMPTY_FIELDS: { name: string; dataTypeID: number }[] = [];
const EMPTY_NAMES: string[] = [];
const EMPTY_TYPES: number[] = [];
const FALLBACK_PARSERS = types.parsers as Record<number, TypeParser | undefined>;

/** Blanks, comments and opening parentheses (a union's first part) before a statement's first word. */
const LEAD = String.raw`^(?:\s|--[^\n]*(?:\n|$)|/\*[\s\S]*?\*/|\()*`;
/** Data statements: the ones kept. */
const KEPT = new RegExp(`${LEAD}(?:select|insert|update|delete|with|values)\\b`, "i");
/** Statements that change no table's columns: they leave the kept statements as they are. */
const LEAVES_TABLES = new RegExp(
  `${LEAD}(?:begin|start|commit|end|rollback|abort|savepoint|release|set|reset|show|listen|unlisten|notify|lock|analyze|analyse|vacuum)\\b`,
  "i",
);
/** A second statement after the first (`exec` runs several). */
const MORE_STATEMENTS = /;\s*\S/;

/** Keywords that can mutate database state even when a statement's CommandComplete tag is `SELECT` (data-modifying CTEs, sequences). */
const WRITE_HINT = /\b(?:insert|update|delete|merge|copy|nextval|setval|into)\b/i;

/** The commands whose rows count in `affectedRows`. */
const COUNTED = new Set(["INSERT", "UPDATE", "DELETE", "COPY", "MERGE"]);

const SYNC = protocol.serialize.sync();
const DESCRIBE_PORTAL = protocol.serialize.describe({ type: "P" });
const EXECUTE = protocol.serialize.execute({});
const EXECUTE_SYNC = joined([EXECUTE, SYNC]);

/** Extracts parameter OIDs and result column metadata from `Describe Statement` replies. */
function describeOf(name: string, described: Reply[]): Kept {
  let paramTypes: number[] = EMPTY_TYPES;
  let fields = EMPTY_FIELDS;
  let fieldNames = EMPTY_NAMES;
  let fieldTypes = EMPTY_TYPES;
  for (let i = 0; i < described.length; i++) {
    const reply = described[i];
    if (!reply) continue;
    if (reply.name === "parameterDescription") {
      paramTypes = (reply as messages.ParameterDescriptionMessage).dataTypeIDs;
    } else if (reply.name === "rowDescription") {
      const desc = (reply as messages.RowDescriptionMessage).fields;
      const len = desc.length;
      fields = new Array(len);
      fieldNames = new Array(len);
      fieldTypes = new Array(len);
      for (let j = 0; j < len; j++) {
        const f = desc[j];
        if (!f) continue;
        fields[j] = { name: f.name, dataTypeID: f.dataTypeID };
        fieldNames[j] = f.name;
        fieldTypes[j] = f.dataTypeID;
      }
    }
  }
  return { name, types: paramTypes, fields, fieldNames, fieldTypes };
}

/** A kept statement that is gone, or whose result's columns changed since it was prepared. */
const lost = (error: unknown) =>
  error instanceof messages.DatabaseError &&
  (error.code === "26000" || (error.code === "0A000" && error.message === "cached plan must not change result type"));

function joined(parts: Uint8Array[]): Uint8Array {
  let size = 0;
  for (const part of parts) size += part.length;
  const message = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    message.set(part, at);
    at += part.length;
  }
  return message;
}

/**
 * The first result of `replies`, as PGlite's `parseResults` reads it. Column metadata comes from the cached
 * `Describe Statement` when available (or `rowDescription` on unnamed fallback), and per-column parsers are
 * resolved once before iterating `dataRow` cells.
 */
function resultOf<T>(
  replies: Reply[],
  defaults: Parsers,
  options: QueryOptions | undefined,
  statement?: Kept,
): Results<T> {
  const customParsers = options?.parsers;
  const rows: unknown[] = [];
  let fields: { name: string; dataTypeID: number }[] = statement ? statement.fields.slice() : [];
  let fieldNames: string[] = statement ? statement.fieldNames : EMPTY_NAMES;
  let fieldTypes: number[] = statement ? statement.fieldTypes : EMPTY_TYPES;
  let colParsers: (TypeParser | undefined)[] | null = null;
  const arrayMode = options?.rowMode === "array";
  let affectedRows = 0;
  for (let r = 0; r < replies.length; r++) {
    const reply = replies[r];
    if (!reply) continue;
    if (reply.name === "rowDescription") {
      const desc = (reply as messages.RowDescriptionMessage).fields;
      const len = desc.length;
      fields = new Array(len);
      fieldNames = new Array(len);
      fieldTypes = new Array(len);
      colParsers = null;
      for (let i = 0; i < len; i++) {
        const f = desc[i];
        if (!f) continue;
        fields[i] = { name: f.name, dataTypeID: f.dataTypeID };
        fieldNames[i] = f.name;
        fieldTypes[i] = f.dataTypeID;
      }
    } else if (reply.name === "dataRow") {
      const values = (reply as messages.DataRowMessage).fields;
      const len = values.length;
      if (colParsers === null) {
        colParsers = new Array(len);
        for (let i = 0; i < len; i++) {
          const oid = fieldTypes[i] as number;
          colParsers[i] = (customParsers?.[oid] ?? defaults[oid] ?? FALLBACK_PARSERS[oid]) as TypeParser | undefined;
        }
      }
      if (arrayMode) {
        const row = new Array(len);
        for (let i = 0; i < len; i++) {
          const raw = values[i];
          if (raw === null || raw === undefined) {
            row[i] = null;
          } else {
            const fn = colParsers[i];
            row[i] = fn ? fn(raw, fieldTypes[i] as number) : raw;
          }
        }
        rows.push(row);
      } else {
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < len; i++) {
          const raw = values[i];
          if (raw === null || raw === undefined) {
            obj[fieldNames[i] as string] = null;
          } else {
            const fn = colParsers[i];
            obj[fieldNames[i] as string] = fn ? fn(raw, fieldTypes[i] as number) : raw;
          }
        }
        rows.push(obj);
      }
    } else if (reply.name === "commandComplete") {
      // A command tag that carries a row count ends in it ("SELECT 2", "UPDATE 3", "INSERT 0 5").
      const text = (reply as messages.CommandCompleteMessage).text;
      const firstSpace = text.indexOf(" ");
      const command = firstSpace === -1 ? text : text.slice(0, firstSpace);
      const lastSpace = text.lastIndexOf(" ");
      const rowCount = lastSpace === -1 ? Number.NaN : Number.parseInt(text.slice(lastSpace + 1), 10);
      if (COUNTED.has(command)) affectedRows += rowCount;
      const result: Results<T> & { rowCount?: number } = {
        rows: rows as T[],
        fields,
        command,
        affectedRows,
      };
      if (!Number.isNaN(rowCount)) result.rowCount = rowCount;
      return result;
    }
  }
  return { affectedRows: 0, rows: [], fields: [] };
}
