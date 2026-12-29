import { inArray as drizzleInArray, notInArray as drizzleNotInArray, is, type SQL, sql } from "drizzle-orm";
import { PgColumn } from "drizzle-orm/pg-core";

/**
 * Query operators re-exported so other packages never depend on drizzle-orm
 * directly (two copies of drizzle in node_modules break its types).
 */
export {
  aliasedTable,
  and,
  arrayContained,
  arrayContains,
  arrayOverlaps,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  ilike,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  not,
  or,
  type SQL,
  sql,
  sum,
} from "drizzle-orm";
export { unionAll } from "drizzle-orm/pg-core";
export * from "./autovacuum";
export * from "./client";
export * from "./migration-guard";
export * from "./pglite";
export * as schema from "./schema";
export {
  ACCOUNT_RUN_ORIGINS,
  type AccountRunOrigin,
  type AgentBrainChain,
  type AgentBrainChainStep,
  MACHINE_ACCOUNT_ROLES,
  type MachineAccountPolicy,
  type MachineAccountRole,
  type PortalApprovalChannel,
  type PortalCardEventKind,
  type PortalPolicy,
  type StoredContextBrain,
} from "./schema";
export * from "./trace";

/** Scalar PostgreSQL column types that bind cleanly as a single typed array parameter (`= ANY($1::type[])`). */
const SCALAR_ARRAY_TYPES: Readonly<Record<string, string>> = {
  PgUUID: "uuid",
  PgText: "text",
  PgVarchar: "varchar",
  PgInteger: "integer",
  PgSerial: "integer",
  PgSmallInt: "smallint",
  PgSmallSerial: "smallint",
  PgBigInt53: "bigint",
  PgBigInt64: "bigint",
  PgBigSerial53: "bigint",
  PgBigSerial64: "bigint",
  PgBoolean: "boolean",
  PgReal: "real",
  PgDoublePrecision: "double precision",
};

function arrayTypeOf(column: unknown): SQL | null {
  if (!is(column, PgColumn)) return null;
  const scalar = SCALAR_ARRAY_TYPES[column.columnType];
  if (scalar) return sql.raw(`${scalar}[]`);
  if (column.columnType === "PgEnumColumn" || column.columnType === "PgEnumObjectColumn") {
    const def = (column as { enum?: { enumName?: string; schema?: string } }).enum;
    if (typeof def?.enumName === "string" && def.enumName.length > 0) {
      return def.schema
        ? sql`${sql.identifier(def.schema)}.${sql.identifier(def.enumName)}[]`
        : sql`${sql.identifier(def.enumName)}[]`;
    }
  }
  return null;
}

/** Encodes a list of non-null scalar values into a PostgreSQL array literal (`{...}`), or null to delegate to Drizzle. */
function encodePgArray(values: readonly unknown[], column: PgColumn): string | null {
  const parts = new Array<string>(values.length);
  for (let i = 0; i < values.length; i++) {
    const raw = values[i];
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "bigint" && typeof raw !== "boolean") {
      return null;
    }
    const mapped = column.mapToDriverValue(raw);
    if (typeof mapped === "string") {
      parts[i] = `"${mapped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    } else if (typeof mapped === "number" || typeof mapped === "bigint" || typeof mapped === "boolean") {
      parts[i] = String(mapped);
    } else {
      return null;
    }
  }
  return `{${parts.join(",")}}`;
}

/**
 * Parameterized `= ANY($1::type[])` replacement for Drizzle's `inArray`: keeps one prepared statement regardless
 * of array length (avoiding statement-cache churn on PGlite and PostgreSQL) and stays under PostgreSQL's 65,535
 * bind-parameter limit. Delegates subqueries, placeholders, null elements and non-scalar columns to Drizzle.
 */
export const inArray: typeof drizzleInArray = ((column: unknown, values: unknown): SQL => {
  if (Array.isArray(values)) {
    if (values.length === 0) return sql`false`;
    const arrayType = arrayTypeOf(column);
    if (arrayType) {
      const encoded = encodePgArray(values, column as PgColumn);
      if (encoded !== null) return sql`${column as PgColumn} = any(${encoded}::${arrayType})`;
    }
  }
  return drizzleInArray(column as never, values as never);
}) as typeof drizzleInArray;

/**
 * Parameterized `<> ALL($1::type[])` replacement for Drizzle's `notInArray` with exact NULL and empty-list parity.
 */
export const notInArray: typeof drizzleNotInArray = ((column: unknown, values: unknown): SQL => {
  if (Array.isArray(values)) {
    if (values.length === 0) return sql`true`;
    const arrayType = arrayTypeOf(column);
    if (arrayType) {
      const encoded = encodePgArray(values, column as PgColumn);
      if (encoded !== null) return sql`${column as PgColumn} <> all(${encoded}::${arrayType})`;
    }
  }
  return drizzleNotInArray(column as never, values as never);
}) as typeof drizzleNotInArray;

/** Escapes `%`, `_`, and `\` for SQL `LIKE` / `ILIKE` patterns. */
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");
