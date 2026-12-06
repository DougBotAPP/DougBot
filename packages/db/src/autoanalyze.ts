import { sql } from "drizzle-orm";
import { type Database, rowsOf } from "./client";

/**
 * The tables autovacuum would analyze now (`relation_needs_vacanalyze` in Postgres's autovacuum.c): rows inserted,
 * updated or deleted since the table's last analyze past `autovacuum_analyze_threshold` plus
 * `autovacuum_analyze_scale_factor` times its rows (a table never analyzed counts none), each setting the table's own
 * first. Tables and materialized views, the system's included, as autovacuum: never a temporary table, nor a
 * partitioned table itself (its partitions are). Nothing while autovacuum is off, or off for the table.
 */
const DUE = sql`select format('%I.%I', n.nspname, c.relname) as name
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'm') and c.relpersistence <> 't'
    and current_setting('autovacuum')::boolean
    and coalesce((select o.option_value::boolean from pg_options_to_table(c.reloptions) o
      where o.option_name = 'autovacuum_enabled'), true)
    and pg_stat_get_mod_since_analyze(c.oid) > coalesce((select o.option_value::float8 from pg_options_to_table(c.reloptions) o
        where o.option_name = 'autovacuum_analyze_threshold'), current_setting('autovacuum_analyze_threshold')::float8)
      + coalesce((select o.option_value::float8 from pg_options_to_table(c.reloptions) o
        where o.option_name = 'autovacuum_analyze_scale_factor'), current_setting('autovacuum_analyze_scale_factor')::float8)
      * greatest(c.reltuples, 0)
  order by c.oid`;

/**
 * Autovacuum's analyze for the built-in database (docs/adr/doug-0142-built-in-database-analyzes-its-tables.md): PGlite
 * runs Postgres alone in the server's process, where no autovacuum worker ever starts, so without this none of its
 * tables would ever be analyzed and the planner would plan a 20,000-message conversation as an empty table. Each table
 * autovacuum would analyze now is analyzed, one statement each, so the server's other queries take their turns between
 * them. Postgres counts a table's changes about a second after they are made. Returns the tables analyzed; one dropped
 * since it was listed is skipped.
 */
export async function analyzeChangedTables(db: Database): Promise<string[]> {
  const analyzed: string[] = [];
  for (const { name } of rowsOf<{ name: string }>(await db.execute(DUE))) {
    try {
      // From the catalog, quoted by `format('%I.%I')`.
      await db.execute(sql.raw(`analyze ${name}`));
      analyzed.push(name);
    } catch (error) {
      if (!undefinedTable(error)) throw error;
    }
  }
  return analyzed;
}

function undefinedTable(error: unknown): boolean {
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.code;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "42P01" || cause === "42P01";
}
