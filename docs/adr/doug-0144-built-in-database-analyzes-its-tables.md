# ADR doug-0144: The built-in database analyzes its tables

- Status: Accepted (its tick vacuums too since doug-0145; §4, the messages' statistics target, added the same day)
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
4. The messages are analyzed at a statistics target of 10 (`STATISTICS_TARGETS` in `packages/db/src/autovacuum.ts`),
   given before each round to every column that lacks it: the table's, each partition's at any depth, and their
   indexes' expression columns. A partition made later (two months ahead of its rows, ADR 0009) gets it at the next
   round. `ANALYZE` reads a sample of 300 times the largest target among a table's columns and its indexes'
   expressions and computes every column's statistics from it, all on the event loop. At Postgres's default target,
   100, a busy conversation's partition of 20,000 messages was read whole: its analyze held the loop 55 to 67 ms in
   the performance benchmark's database (`bun run bench:perf`), the longest hold of its busy minute. At 10 (Postgres's
   own default before 8.4) the sample is 3,000 rows and the same analyze takes 8 to 10 ms. Every column keeps its
   statistics (up to 10 common values and a 10-bucket histogram). The plans keep their shape: of the 203 statements
   the benchmark's operations ran, compared with `EXPLAIN` at both targets, no generic plan changed (the plans the
   database's kept statements run, doug-0143), and two custom plans did, both no slower: a thread's latest replies
   (0.30 and 0.29 ms) and an agent's latest media message in a conversation, which the default's statistics read
   through the conversation's index (6.75 ms) and the smaller sample's through two indexes at once (0.25 ms). Which
   plan a statement runs can change: from 3,000 rows Postgres counts fewer conversations in a partition (23 of the
   benchmark's 50), so a generic plan that finds one conversation's messages expects more of them and costs more
   (135.6 against 74.9 for a conversation's latest messages since a time), and two such reads are planned again on
   each call (`plan_cache_mode` auto, doug-0143): 0.4 ms more each, 120 calls in the busy minute, about 0.1 s of it.
   In one benchmark run of four, a message read by its id and the wake-up of the runs waiting in a conversation were
   planned on each call too. Against the same branch without the target, the busy minute's longest hold fell from 54
   to 68 ms to 13 to 20 ms in three pairs of benchmark runs; in a fourth, run while the machine was loaded (every
   request of the run with the target was slower, even one that reads nothing), both held the loop about 50 ms. Its
   CPU and a provider turn stayed within the runs' spread. Other tables, `default_statistics_target` and a Postgres
   server are unchanged.

## Consequences

- The built-in database's plans come from its tables' real sizes and values, as on a Postgres server.
- An analyze runs on the event loop: a table read whole (up to Postgres's sample of 30,000 rows) takes tens of
  milliseconds, once per tenth of the table changed; the first minute after an upgrade analyzes every table once. The
  messages, the largest tables, are read 3,000 rows at a time (§4); finding a column without its target costs under
  half a millisecond a round, and giving it one closes the built-in database's kept statements once (doug-0143), as
  any change to a table does. A dump of the built-in database carries the targets (`pg_dump` writes each column's).
- From the smaller sample the messages' columns can look to hold fewer distinct values than they do (§4), and a
  statement whose generic plan then costs more than planning it again is planned on each call, as on any Postgres.
- Vacuum is left out: the built-in database still reclaims dead rows only as Postgres does without it (pruning pages as
  it reads them). Running it the same way is a decision of its own.
