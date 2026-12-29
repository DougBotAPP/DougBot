import { type SQL, sql } from "@dougbot/db";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** JSON references can be missing or malformed. Keep the referenced UUID column indexable. */
export const uuidFromText = (ref: SQL) => sql`case when ${ref} ~* ${UUID.source} then (${ref})::uuid end`;
