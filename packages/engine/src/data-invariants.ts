import { type Database, rowsOf, sql } from "@dougbot/db";

/**
 * What must hold of the stored rows of any server, asked of the database itself: the rules the code keeps between
 * tables that no constraint says. Reads only, and answers with a rule's name and how many rows break it, never with
 * a row. Printed by `bun run check:data`.
 */
export type DataBreach = { rule: string; rows: number };

/**
 * Each rule's query lists the rows that break it. A few minutes' slack is work on its way, not a breach. A status is
 * compared as the enum it is, never as text, so a word that isn't one of its values fails instead of matching nothing.
 */
export const DATA_RULES: Record<string, string> = {
  "a run that ended says when":
    "select 1 from agent_runs where status in ('done', 'failed', 'canceled') and finished_at is null",
  "a run still open has no end":
    "select 1 from agent_runs where status in ('queued', 'running') and finished_at is not null",
  "a run ends after it starts": "select 1 from agent_runs where finished_at < started_at",
  "a run waiting for an approval has one to wait for": `select 1 from agent_runs r where r.status = 'waiting_approval'
     and not exists (select 1 from approvals p where p.run_id = r.id and p.status = 'pending')`,
  "no approval is left asking for a run that ended": `select 1 from approvals p join agent_runs r on r.id = p.run_id
     where p.status = 'pending' and r.status in ('done', 'failed', 'canceled')
       and r.finished_at < now() - interval '10 minutes'`,
  "a decided approval says when":
    "select 1 from approvals where status in ('approved', 'refused') and decided_at is null",
  "nothing refused was carried out":
    "select 1 from approvals where executed_at is not null and status in ('pending', 'refused', 'expired')",
  "an approval past its time is closed":
    "select 1 from approvals where status = 'pending' and expires_at < now() - interval '1 hour'",
  "no job goes past its attempts": "select 1 from outbox where attempts > max_attempts",
  "an answered question says when":
    "select 1 from agent_consultations where status = 'answered' and answered_at is null",
  "no agent asks itself": "select 1 from agent_consultations where asker_agent_id = target_agent_id",
  "a deleted routine is off": "select 1 from routines where active and deleted_at is not null",
  "a routine that is on and has a time knows its next one": `select 1 from routines r where r.active and r.deleted_at is null
     and (r.trigger_type = 'once' or (r.trigger_type = 'schedule' and coalesce(r.rule::text, r.cron) is not null))
     and r.next_run_at is null and not exists (select 1 from routine_runs x where x.routine_id = r.id and x.finished_at is null)`,
  "a workspace's tasks have a number each": "select 1 from issues group by org_id, number having count(*) > 1",
  "a card is on its list's board":
    "select 1 from kanban_cards c join kanban_lists l on l.id = c.list_id where l.board_id <> c.board_id",
  "no task is inside itself": `with recursive up(id, parent) as (
       select id, parent_issue_id from issues where parent_issue_id is not null
       union select up.id, i.parent_issue_id from up join issues i on i.id = up.parent where i.parent_issue_id is not null
     ) select 1 from up where id = parent`,
  "no folder is inside itself": `with recursive up(id, parent) as (
       select id, parent_id from drive_folders where parent_id is not null
       union select up.id, f.parent_id from up join drive_folders f on f.id = up.parent where f.parent_id is not null
     ) select 1 from up where id = parent`,
  "no use is negative": "select 1 from usage_records where input_tokens < 0 or output_tokens < 0 or cost_nano_usd < 0",
};

/** Every foreign key between two tables that both belong to a workspace, read from the database's own catalog. */
async function tenantLinks(db: Database): Promise<{ rule: string; query: string }[]> {
  const found = await db.execute(sql`
    select c.conrelid::regclass::text || '.' || a.attname || ' stays in its workspace' as rule,
      format('select 1 from %s c join %s p on p.%I = c.%I where c.org_id <> p.org_id',
        c.conrelid::regclass, c.confrelid::regclass, fa.attname, a.attname) as query
    from pg_constraint c
    join lateral unnest(c.conkey, c.confkey) as u(k, f) on true
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = u.k
    join pg_attribute fa on fa.attrelid = c.confrelid and fa.attnum = u.f
    where c.contype = 'f' and c.conparentid = 0 and a.attname <> 'org_id' and fa.attname = 'id'
      and exists (select 1 from pg_attribute x where x.attrelid = c.conrelid and x.attname = 'org_id' and not x.attisdropped)
      and exists (select 1 from pg_attribute x where x.attrelid = c.confrelid and x.attname = 'org_id' and not x.attisdropped)
    order by 1`);
  return (found as unknown as { rows: { rule: string; query: string }[] }).rows;
}

/** Single-pass table scans folding multiple same-table `DATA_RULES` via `COUNT(*) FILTER (WHERE ...)`. */
const GROUPED_TABLE_SCANS: { query: string; rules: { alias: string; rule: string }[] }[] = [
  {
    rules: [
      { alias: "r0", rule: "a run that ended says when" },
      { alias: "r1", rule: "a run still open has no end" },
      { alias: "r2", rule: "a run ends after it starts" },
      { alias: "r3", rule: "a run waiting for an approval has one to wait for" },
    ],
    query: `select
      count(*) filter (where r.status in ('done', 'failed', 'canceled') and r.finished_at is null)::int as r0,
      count(*) filter (where r.status in ('queued', 'running') and r.finished_at is not null)::int as r1,
      count(*) filter (where r.finished_at < r.started_at)::int as r2,
      count(*) filter (where case when r.status = 'waiting_approval'
        then not exists (select 1 from approvals p where p.run_id = r.id and p.status = 'pending')
        else false end)::int as r3
    from agent_runs r`,
  },
  {
    rules: [
      { alias: "r0", rule: "no approval is left asking for a run that ended" },
      { alias: "r1", rule: "a decided approval says when" },
      { alias: "r2", rule: "nothing refused was carried out" },
      { alias: "r3", rule: "an approval past its time is closed" },
    ],
    query: `select
      count(*) filter (where case when p.status = 'pending'
        then exists (select 1 from agent_runs r where r.id = p.run_id
          and r.status in ('done', 'failed', 'canceled') and r.finished_at < now() - interval '10 minutes')
        else false end)::int as r0,
      count(*) filter (where p.status in ('approved', 'refused') and p.decided_at is null)::int as r1,
      count(*) filter (where p.executed_at is not null and p.status in ('pending', 'refused', 'expired'))::int as r2,
      count(*) filter (where p.status = 'pending' and p.expires_at < now() - interval '1 hour')::int as r3
    from approvals p`,
  },
  {
    rules: [
      { alias: "r0", rule: "an answered question says when" },
      { alias: "r1", rule: "no agent asks itself" },
    ],
    query: `select
      count(*) filter (where status = 'answered' and answered_at is null)::int as r0,
      count(*) filter (where asker_agent_id = target_agent_id)::int as r1
    from agent_consultations`,
  },
  {
    rules: [
      { alias: "r0", rule: "a deleted routine is off" },
      { alias: "r1", rule: "a routine that is on and has a time knows its next one" },
    ],
    query: `select
      count(*) filter (where r.active and r.deleted_at is not null)::int as r0,
      count(*) filter (where case when r.active and r.deleted_at is null
        and (r.trigger_type = 'once' or (r.trigger_type = 'schedule' and coalesce(r.rule::text, r.cron) is not null))
        and r.next_run_at is null
        then not exists (select 1 from routine_runs x where x.routine_id = r.id and x.finished_at is null)
        else false end)::int as r1
    from routines r`,
  },
];

const GROUPED_RULE_NAMES = new Set(GROUPED_TABLE_SCANS.flatMap((g) => g.rules.map((r) => r.rule)));
const DEFAULT_DATA_CONCURRENCY = 4;

/** Checks every rule with single-pass table aggregates and bounded concurrency, returning the broken ones. */
export async function dataBreaches(
  db: Database,
  options: { concurrency?: number } = {},
): Promise<{ checked: number; breaches: DataBreach[] }> {
  const staticEntries = Object.entries(DATA_RULES);
  const links = await tenantLinks(db);
  const orderedRules = [...staticEntries.map(([rule]) => rule), ...links.map((l) => l.rule)];
  const counts = new Map<string, number>();

  const tasks: (() => Promise<void>)[] = [];
  for (const group of GROUPED_TABLE_SCANS) {
    if (group.rules.every((r) => r.rule in DATA_RULES)) {
      tasks.push(async () => {
        const [row] = rowsOf<Record<string, number | string>>(await db.execute(sql.raw(group.query)));
        for (const { alias, rule } of group.rules) {
          counts.set(rule, Number(row?.[alias] ?? 0));
        }
      });
    }
  }
  const singleRules = [
    ...staticEntries.filter(([rule]) => !GROUPED_RULE_NAMES.has(rule)).map(([rule, query]) => ({ rule, query })),
    ...links,
  ];
  for (const { rule, query } of singleRules) {
    tasks.push(async () => {
      const [row] = rowsOf<{ n: number | string }>(
        await db.execute(sql.raw(`select count(*)::int as n from (${query}) broken`)),
      );
      counts.set(rule, Number(row?.n ?? 0));
    });
  }

  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_DATA_CONCURRENCY, tasks.length || 1));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < tasks.length) {
        const idx = cursor++;
        await tasks[idx]?.();
      }
    }),
  );

  const breaches: DataBreach[] = [];
  for (const rule of orderedRules) {
    const rows = counts.get(rule) ?? 0;
    if (rows > 0) breaches.push({ rule, rows });
  }
  return { checked: orderedRules.length, breaches };
}
