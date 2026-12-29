import { and, type Database, type Executor, eq, rowsOf, schema, sql } from "@dougbot/db";

/** Read both defaults in the same snapshot. Scheduling still checks membership separately. */
export async function storedZones(db: Executor, orgId: string, userId: string | null) {
  const { organizations, organizationMembers: m, organizationSettings: s } = schema;
  const [row] = await db
    .select({ personal: m.timezone, workspace: s.timezone })
    .from(organizations)
    .leftJoin(s, eq(s.orgId, organizations.id))
    .leftJoin(m, and(eq(m.orgId, organizations.id), userId === null ? sql`false` : eq(m.userId, userId)))
    .where(eq(organizations.id, orgId));
  return row;
}

export async function personZone(db: Executor, orgId: string, userId: string | null) {
  const row = await storedZones(db, orgId, userId);
  return row?.personal ?? row?.workspace ?? "UTC";
}

/** The zone names Postgres knows, and the same names in lower case as one array literal. */
interface ZoneNames {
  names: Set<string>;
  lowerLiteral: string;
}

/** A newer list (the database upgraded under a running server) is noticed within this. */
const KEPT_MS = 24 * 3600_000;

const kept = new WeakMap<Database, { at: number; list: Promise<ZoneNames> }>();

/**
 * `pg_timezone_names`, kept for a day. Every read of that view opens each time zone file of the database's machine
 * (tens of milliseconds, which the built-in database spends on the server's own thread), so no statement that runs
 * often may read it itself. A read that failed or came back empty is not kept: the next ask reads again.
 */
function zoneNames(db: Database): Promise<ZoneNames> {
  const last = kept.get(db);
  if (last && Date.now() - last.at < KEPT_MS) return last.list;
  const list = db.execute(sql`select name from pg_timezone_names`).then((r) => {
    const names = rowsOf<{ name: string }>(r).map((x) => x.name);
    return { names: new Set(names), lowerLiteral: `{${names.map((n) => n.toLowerCase()).join(",")}}` };
  });
  const entry = { at: Date.now(), list };
  kept.set(db, entry);
  const drop = () => {
    if (kept.get(db) === entry) kept.delete(db);
  };
  list.then(({ names }) => {
    if (names.size === 0) drop();
  }, drop);
  return list;
}

/**
 * Whether `tz` is a time zone name Postgres knows: every IANA name and its legacy aliases (`EST5EDT`, `GMT`, `Japan`),
 * never an offset like `+05:30`, which Postgres would read the POSIX way, inverted.
 */
export async function knownTimeZone(db: Database, tz: string): Promise<boolean> {
  if (!tz || tz.length > 64) return false;
  return (await zoneNames(db)).names.has(tz);
}

/**
 * For a statement that turns stored time zones into local time: `with ${await knownZones(db)} …`, then `zoneSql(zone,
 * fallback)` (`right-hand-prefs.ts`). The database's own names, never JavaScript's: one it doesn't know would fail the
 * whole statement, for every workspace. One parameter for them all.
 */
export async function knownZones(db: Database) {
  const { lowerLiteral } = await zoneNames(db);
  return sql`zones as materialized (select unnest(${lowerLiteral}::text[]) as name)`;
}
