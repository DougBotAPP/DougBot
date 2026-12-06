# ADR doug-0142: The built-in database analyzes its tables

- Status: Accepted (its tick vacuums too since doug-0143)
- Date: 2026-12-06

## Context

Postgres plans a query from each table's statistics: how many rows it holds and what its columns' values look like.
They are gathered by `ANALYZE`, which a Postgres server's autovacuum runs by itself once enough of a table changed.

The built-in database (ADR 0060 §2) is PGlite: Postgres alone in the server's process, in single-user mode, where no
autovacuum worker ever starts. Nothing else analyzes it, so none of its tables ever had statistics, whatever their
size. With none, the planner guesses every condition's selectivity, and on a busy workspace it chose scans that read a
whole 20,000-message partition for a conversation's latest messages: three statements of a provider turn took about
5 ms each, and under 1 ms once the tables were analyzed.

## Decision

1. The built-in database runs autovacuum's analyze itself: every minute (autovacuum's `autovacuum_naptime`), the
   workers analyze each table autovacuum would analyze then (`analyzeChangedTables` in
   `packages/db/src/autoanalyze.ts`, the `autoanalyze` tick of `apps/server/src/workers.ts`, only when the database is
   the built-in one). The rule is Postgres's own (`relation_needs_vacanalyze`): rows inserted, updated or deleted since
   the table's last analyze past `autovacuum_analyze_threshold` plus `autovacuum_analyze_scale_factor` times its rows,
   the table's own settings first, nothing while autovacuum is off for it; tables and materialized views, the system's
   included, never a temporary table nor a partitioned table itself (its partitions are).
2. One statement per table, so the server's other queries take their turns between them (the built-in database starts
   each statement on a turn of the event loop of its own).
3. A Postgres server is unchanged: its autovacuum does this.

## Consequences

- The built-in database's plans come from its tables' real sizes and values, as on a Postgres server.
- An analyze runs on the event loop: a table read whole (up to Postgres's sample of 30,000 rows) takes tens of
  milliseconds, once per tenth of the table changed; the first minute after an upgrade analyzes every table once.
- Vacuum is left out: the built-in database still reclaims dead rows only as Postgres does without it (pruning pages as
  it reads them). Running it the same way is a decision of its own.
