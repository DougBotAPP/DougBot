import { type Database, type Executor, type schema, sql, type Transaction, textArray } from "@dougbot/db";

type OrderedList = "channel-categories" | "agent-groups" | "crm" | "issue_columns";

export async function lockList(tx: Transaction, orgId: string, list: OrderedList) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${list}:${orgId.toLowerCase()}`}))`);
}

/** Serialize read-modify-write edits of the same workspace list, including moves between its sections. */
export function arrange<T>(db: Database, orgId: string, list: OrderedList, edit: (tx: Transaction) => Promise<T>) {
  return db.transaction(async (tx) => {
    await lockList(tx, orgId, list);
    return edit(tx);
  });
}

/** The arrays are ordered, unique UUIDs. SQL ordinality starts at one, sidebar positions at zero. */
export const orderedIds = (ids: string[]) => sql`unnest(${textArray(ids)}::uuid[]) with ordinality q(id, place)`;

type Ordered =
  | typeof schema.channelCategories
  | typeof schema.agentGroups
  | typeof schema.issueColumns
  | typeof schema.portalLists;

export async function writePositions(db: Executor, table: Ordered, orgId: string, ids: string[]) {
  if (!ids.length) return;
  await db.execute(sql`update ${table} t set position = q.place - 1
    from ${orderedIds(ids)} where t.org_id = ${orgId}::uuid and t.id = q.id`);
}

/** A move's index is measured among the other rows, even within the same section. */
export function placeAt(ids: string[], id: string, index = Infinity) {
  const rest = ids.filter((other) => other !== id);
  rest.splice(Math.max(0, Math.trunc(index)), 0, id);
  return rest;
}
