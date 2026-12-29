import { sql } from "@dougbot/db";
import type { z } from "zod";
import { ValidationError } from "./errors";

/** An opaque page cursor: the sort key of a page's last row, as base64url JSON. */
export const encodeCursor = (key: readonly unknown[]) => Buffer.from(JSON.stringify(key)).toString("base64url");

/** The sort key in `cursor`, checked against `shape`; a ValidationError `invalid_cursor` when it isn't one. */
export function decodeCursor<T>(cursor: string, shape: z.ZodType<T>): T {
  try {
    return shape.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
  } catch {
    throw new ValidationError("Invalid cursor", "invalid_cursor");
  }
}

// The stored time whole, microseconds included, which a JS Date drops: what a cursor carries when a page is ordered
// and continued by the stored column itself, which an index on it serves and no expression of it does.
export const micros = (column: unknown) =>
  sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** `(at, id)` before a page's cursor, for a list newest first. */
export const olderThan = (at: unknown, id: unknown, after: [string, string] | null) =>
  after ? sql`(${at}, ${id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined;
