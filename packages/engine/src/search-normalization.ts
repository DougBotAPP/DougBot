import { SEARCH_NORMAL_ACCENTED, SEARCH_NORMAL_PLAIN, sql } from "@dougbot/db";

/** Lower case without accents: the same in TypeScript and in SQL (`normalSql`), so `ilike` needs no extension. */
export const normalOf = (v: string) => v.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
export const normalSql = (column: ReturnType<typeof sql>) =>
  sql`translate(lower(${column}), ${SEARCH_NORMAL_ACCENTED}, ${SEARCH_NORMAL_PLAIN})`;
/**
 * Constant-literal `translate(lower(...))` matching `EXTRA_COLUMNS` expression indexes (Postgres only matches an
 * expression index when the query AST contains the same literal constants rather than bound parameters).
 */
export const normalLiteralSql = (expr: ReturnType<typeof sql>) =>
  sql`translate(lower(${expr}), '${sql.raw(SEARCH_NORMAL_ACCENTED)}', '${sql.raw(SEARCH_NORMAL_PLAIN)}')`;
