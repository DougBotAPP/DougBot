import { type Executor, rowsOf, schema, sql, type Transaction } from "@dougbot/db";

import { caches } from "./cache";

// A person's handle takes precedence over an archived agent or a legacy alias.
export function forgetHandleCaches(orgId: string) {
  caches.people.delete(`${orgId}:`);
  caches.agents.delete(`${orgId}:archived`);
  caches.agents.delete(`${orgId}:old-handles`);
  caches.channelMembers.deletePrefix(`${orgId}:`);
}

export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

// The two unique indexes cannot arbitrate a race between a person and an agent, or cover former
// handles. Read reservations in a fresh statement after the previous writer commits (ADR 0008).
export const lockHandles = (tx: Transaction, orgId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('handles:' || ${orgId}::uuid::text, 0))`);

export function withHandleLock<T>(db: Executor, orgId: string, write: (tx: Transaction) => Promise<T>) {
  const locked = async (tx: Transaction) => {
    await lockHandles(tx, orgId);
    return write(tx);
  };
  return "rollback" in db ? locked(db) : db.transaction(locked);
}

/** Every reserved handle, including archived agents and previous names. A rename can reuse its own. */
export async function takenHandles(db: Executor, orgId: string, exceptAgentId?: string, prefix?: string) {
  const except = exceptAgentId === undefined ? sql`` : sql`and id::text <> ${exceptAgentId}`;
  const filter = prefix === undefined ? sql`` : sql`and starts_with(handle, ${prefix})`;
  const rows = rowsOf<{ handle: string }>(
    await db.execute(sql`
    select handle from (
      select handle from ${schema.organizationMembers} where org_id = ${orgId}::uuid
      union all
      select unnest(array_prepend(handle, previous_handles)) from ${schema.agents}
      where org_id = ${orgId}::uuid ${except}
    ) reserved where handle <> '' ${filter}`),
  );
  return new Set(rows.map((r) => r.handle));
}

/** The first free suffix that fits within 32 characters, as the apps suggest. */
export function freeHandle(base: string, taken: Set<string>, next?: Map<string, number>) {
  for (let n = next?.get(base) ?? 2; ; n++) {
    const handle = `${base.slice(0, 31 - String(n).length).replace(/[-_]+$/, "")}-${n}`;
    if (!taken.has(handle)) {
      next?.set(base, n + 1);
      return handle;
    }
  }
}
