import { and, type Executor, eq, inArray, schema, sql } from "@dougbot/db";
import { batchById } from "./batch-by-id";

const { users } = schema;
const read = batchById(async (db, _org, _key, groups: string[][]) => {
  const ids = [...new Set(groups.flat())];
  const rows = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(
      ids.length < 32768
        ? inArray(users.id, ids)
        : sql`${users.id} in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`,
    );
  return new Map(rows.map((row) => [row.id, row.name]));
});

/** Account names for already authorized IDs. A parallel lookup never adds keys to this caller's result. */
export async function userNamesOf(db: Executor, ids: readonly (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  const result = new Map<string, string>();
  if (!wanted.length) return result;
  const names = await read(db, "", "", wanted);
  for (const id of wanted) {
    const name = names.get(id);
    if (name !== undefined) result.set(id, name);
  }
  return result;
}

type Source = Pick<typeof schema.messages.$inferSelect, "authorUserId" | "authorAgentId">;

/** Keep person and agent IDs separate even if an account's text ID is a UUID. */
export async function messageAuthors(
  db: Executor,
  orgId: string,
  rows: readonly Source[],
  style: "name" | "handle" | "mention" = "mention",
) {
  const { agents } = schema;
  const ids = [...new Set(rows.flatMap((m) => (m.authorAgentId ? [m.authorAgentId] : [])))];
  const [people, bots] = await Promise.all([
    userNamesOf(
      db,
      rows.map((m) => m.authorUserId),
    ),
    ids.length
      ? db
          .select({ id: agents.id, name: agents.name, handle: agents.handle })
          .from(agents)
          .where(and(eq(agents.orgId, orgId), inArray(agents.id, ids)))
      : [],
  ]);
  const labels = new Map(
    bots.map((a) => [a.id, style === "name" ? a.name : style === "handle" ? `agent ${a.handle}` : `@${a.handle}`]),
  );
  const name = (m: Source) =>
    m.authorUserId ? people.get(m.authorUserId) : m.authorAgentId ? labels.get(m.authorAgentId) : undefined;
  const author = (m: Source) => name(m) ?? (m.authorUserId ? "someone" : m.authorAgentId ? "an agent" : "system");
  return { people, bots, labels, name, author };
}
