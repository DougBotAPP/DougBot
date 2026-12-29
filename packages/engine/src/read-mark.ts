import { type Database, prepareSql, type SQL, sql } from "@dougbot/db";
import { preparedFor } from "./cache";

const fields = {
  orgId: sql`${sql.placeholder("orgId")}`,
  actorId: sql`${sql.placeholder("actorId")}`,
  id: sql`${sql.placeholder("id")}`,
  at: sql`${sql.placeholder("at")}::timestamptz`,
  now: sql`${sql.placeholder("now")}::timestamptz`,
};

type Mark = { orgId: string; actorId: string; id: string; at: Date; now: Date };

// Only the statement shape lives across calls. A transaction has its own handle, and every
// execution supplies its own viewer, target and clocks, including while another mark is in flight.
export function readMark(name: string, build: (params: typeof fields, events: boolean) => SQL) {
  const prepare = (events: boolean) => preparedFor((db) => prepareSql(db, name, build(fields, events)));
  const silent = prepare(false);
  const publishing = prepare(true);
  return (db: Database, events: boolean, { orgId, actorId, id, at, now }: Mark) =>
    (events ? publishing : silent)(db).execute({ orgId, actorId, id, at: at.toISOString(), now: now.toISOString() });
}
