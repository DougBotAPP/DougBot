import { sql } from "drizzle-orm";
import { type Database, rowsOf } from "./client";

/**
 * What autovacuum would do now to each table (`relation_needs_vacanalyze` in Postgres's autovacuum.c), with each
 * table's own settings before the server's (a TOAST table without settings of its own takes its table's):
 *
 * - vacuum: its dead rows past `autovacuum_vacuum_threshold` plus `autovacuum_vacuum_scale_factor` times its rows (at
 *   most `autovacuum_vacuum_max_threshold`), or rows inserted since its last vacuum past
 *   `autovacuum_vacuum_insert_threshold` plus `autovacuum_vacuum_insert_scale_factor` times its rows not yet frozen;
 *   and, whatever its settings, a table whose oldest transaction or multixact is older than
 *   `autovacuum_freeze_max_age` or `autovacuum_multixact_freeze_max_age` (the table's own only lower them);
 * - analyze: rows inserted, updated or deleted since its last analyze past `autovacuum_analyze_threshold` plus
 *   `autovacuum_analyze_scale_factor` times its rows; never a TOAST table, nor `pg_statistic`.
 *
 * A table never vacuumed nor analyzed counts no rows. Tables, materialized views and TOAST tables, the system's
 * included, as autovacuum: never a temporary table, nor a partitioned table itself (its partitions are). While
 * autovacuum is off, or off for the table, only what its age forces. Regular tables first, then TOAST tables.
 */
const DUE = sql`select format('%I.%I', n.nspname, c.relname) as name, d.vacuum, d.analyze
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  left join pg_class m on c.relkind = 't' and m.reltoastrelid = c.oid
  cross join lateral (
    select
      max(o.option_value) filter (where o.option_name = 'autovacuum_enabled')::boolean as enabled,
      max(o.option_value) filter (where o.option_name = 'autovacuum_vacuum_threshold')::float8 as vacuum_base,
      max(o.option_value) filter (where o.option_name = 'autovacuum_vacuum_scale_factor')::float8 as vacuum_scale,
      max(o.option_value) filter (where o.option_name = 'autovacuum_vacuum_max_threshold')::float8 as vacuum_max,
      max(o.option_value) filter (where o.option_name = 'autovacuum_vacuum_insert_threshold')::float8 as insert_base,
      max(o.option_value) filter (where o.option_name = 'autovacuum_vacuum_insert_scale_factor')::float8 as insert_scale,
      max(o.option_value) filter (where o.option_name = 'autovacuum_analyze_threshold')::float8 as analyze_base,
      max(o.option_value) filter (where o.option_name = 'autovacuum_analyze_scale_factor')::float8 as analyze_scale,
      max(o.option_value) filter (where o.option_name = 'autovacuum_freeze_max_age')::float8 as freeze_max_age,
      max(o.option_value) filter (where o.option_name = 'autovacuum_multixact_freeze_max_age')::float8 as multixact_max_age
    from pg_options_to_table(coalesce(c.reloptions, m.reloptions)) o
  ) r
  cross join lateral (
    select
      coalesce(r.vacuum_base, current_setting('autovacuum_vacuum_threshold')::float8) as vacuum_base,
      coalesce(r.vacuum_scale, current_setting('autovacuum_vacuum_scale_factor')::float8) as vacuum_scale,
      coalesce(r.vacuum_max, current_setting('autovacuum_vacuum_max_threshold')::float8) as vacuum_max,
      coalesce(r.insert_base, current_setting('autovacuum_vacuum_insert_threshold')::float8) as insert_base,
      coalesce(r.insert_scale, current_setting('autovacuum_vacuum_insert_scale_factor')::float8) as insert_scale,
      coalesce(r.analyze_base, current_setting('autovacuum_analyze_threshold')::float8) as analyze_base,
      coalesce(r.analyze_scale, current_setting('autovacuum_analyze_scale_factor')::float8) as analyze_scale,
      greatest(c.reltuples, 0) as tuples,
      case when c.relpages > 0 and c.relallfrozen > 0
        then 1 - least(c.relallfrozen, c.relpages)::float8 / c.relpages else 1 end as unfrozen,
      (c.relfrozenxid::text::bigint >= 3 and age(c.relfrozenxid) > least(
        coalesce(r.freeze_max_age, current_setting('autovacuum_freeze_max_age')::float8),
        current_setting('autovacuum_freeze_max_age')::float8))
      or (c.relminmxid::text::bigint <> 0 and mxid_age(c.relminmxid) > least(
        coalesce(r.multixact_max_age, current_setting('autovacuum_multixact_freeze_max_age')::float8),
        current_setting('autovacuum_multixact_freeze_max_age')::float8)) as forced,
      coalesce(r.enabled, true) and current_setting('autovacuum')::boolean as automatic
  ) s
  cross join lateral (
    select
      s.forced or (s.automatic and (
        pg_stat_get_dead_tuples(c.oid) > case when s.vacuum_max >= 0
          then least(s.vacuum_base + s.vacuum_scale * s.tuples, s.vacuum_max)
          else s.vacuum_base + s.vacuum_scale * s.tuples end
        or (s.insert_base >= 0
          and pg_stat_get_ins_since_vacuum(c.oid) > s.insert_base + s.insert_scale * s.tuples * s.unfrozen)
      )) as vacuum,
      c.relkind <> 't' and c.oid <> 'pg_catalog.pg_statistic'::regclass
        and (s.automatic or (s.forced and current_setting('autovacuum')::boolean))
        and pg_stat_get_mod_since_analyze(c.oid) > s.analyze_base + s.analyze_scale * s.tuples as analyze
  ) d
  where c.relkind in ('r', 'm', 't') and c.relpersistence <> 't' and (d.vacuum or d.analyze)
  order by c.relkind = 't', c.oid`;

/** What one round did, by table name (`schema.table`, quoted where it needs it). */
export interface AutovacuumRound {
  vacuumed: string[];
  analyzed: string[];
}

/**
 * Autovacuum for the built-in database (docs/adr/doug-0144-built-in-database-analyzes-its-tables.md,
 * docs/adr/doug-0145-built-in-database-vacuums-its-tables.md): PGlite runs Postgres alone in the server's process, where
 * no autovacuum worker ever starts, so without this none of its tables would ever be analyzed (the planner would plan a
 * 20,000-message conversation as an empty table) nor vacuumed (every row an update or a delete left behind would stay in
 * its table's indexes, read again by every scan). Each table autovacuum would vacuum or analyze now is, one statement
 * each, so the server's other queries take their turns between them, as autovacuum runs them: a table's vacuum leaves
 * its TOAST table to that table's own turn and the database's oldest transaction is updated once, after the round.
 * Postgres counts a table's changes about a second after they are made. A table dropped since it was listed is skipped.
 */
export async function autovacuum(db: Database): Promise<AutovacuumRound> {
  const round: AutovacuumRound = { vacuumed: [], analyzed: [] };
  const due = rowsOf<{ name: string; vacuum: boolean; analyze: boolean }>(await db.execute(DUE));
  for (const { name, vacuum, analyze } of due) {
    try {
      // From the catalog, quoted by `format('%I.%I')`.
      if (vacuum) {
        await db.execute(
          sql.raw(`vacuum (${analyze ? "analyze, " : ""}process_toast false, skip_database_stats) ${name}`),
        );
        round.vacuumed.push(name);
      } else {
        await db.execute(sql.raw(`analyze ${name}`));
      }
      if (analyze) round.analyzed.push(name);
    } catch (error) {
      if (!undefinedTable(error)) throw error;
    }
  }
  if (round.vacuumed.length > 0) await db.execute(sql.raw("vacuum (only_database_stats)"));
  return round;
}

function undefinedTable(error: unknown): boolean {
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.code;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "42P01" || cause === "42P01";
}
