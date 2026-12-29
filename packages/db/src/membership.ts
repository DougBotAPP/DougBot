import { notInArray as excludes, inArray as includes, is, type SQLWrapper, sql } from "drizzle-orm";
import { makePgArray, PgText, PgUUID } from "drizzle-orm/pg-core";

export const textArray = (values: string[]) => sql`${makePgArray(values)}::text[]`;

// Bind large lists once, keeping the same statement across sizes. Leave empty lists, placeholders,
// subqueries and columns that need their own encoders to Drizzle.
function arrayBind(column: SQLWrapper, values: readonly unknown[] | SQLWrapper) {
  if (!Array.isArray(values) || values.length < 32) return;
  if (!is(column, PgText) && !is(column, PgUUID)) return;
  for (const value of values) if (typeof value !== "string") return;
  return is(column, PgUUID) ? sql`${makePgArray(values)}::uuid[]` : textArray(values);
}

export const inArray: typeof includes = (column: SQLWrapper, values: readonly unknown[] | SQLWrapper) => {
  const bind = arrayBind(column, values);
  return bind ? sql`${column} = any(${bind})` : includes(column, values);
};

export const notInArray: typeof excludes = (column: SQLWrapper, values: unknown[] | SQLWrapper) => {
  const bind = arrayBind(column, values);
  return bind ? sql`${column} <> all(${bind})` : excludes(column, values);
};
