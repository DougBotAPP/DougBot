# ADR doug-0145: The built-in database vacuums its tables

- Status: Accepted
- Date: 2026-12-06

## Context

An update or a delete leaves the row it replaced behind as a dead row, in its table and in every index that pointed at
it. A Postgres server's autovacuum removes them once enough of a table is dead, and an index scan stops reading them.

The built-in database (ADR 0060 §2) is PGlite: Postgres alone in the server's process, in single-user mode, where no
autovacuum worker ever starts. doug-0144 had the server run autovacuum's analyze itself and left vacuum out, so nothing
vacuums the built-in database: Postgres only prunes a page's dead rows as it reads the page, and the indexes keep their
entries for every dead row until a vacuum.

The busiest tables are the ones that keep them. After the performance benchmark's busy minute (a seeded workspace,
`bun run bench:perf`), the outbox held 4,266 live rows and 7,504 dead ones, each of its 7,504 updates having added
index entries (a job's status is in its indexes' conditions); notifications 411 live and 980 dead; agent runs 180 and
370. The due-jobs index the outbox reads before each claim held an entry for every job queued since
the server started: a check that found no job due read 2,921 entries and 138 table pages (0.5 ms), and every claim read
them again. It only grows with the server's uptime.

## Decision

1. The workers' tick that analyzed the built-in database (`autoanalyze`, doug-0144) is now `autovacuum`
   (`autovacuum` in `packages/db/src/autovacuum.ts`, every minute, autovacuum's `autovacuum_naptime`, only when the
   database is the built-in one), and runs autovacuum's whole decision for each table, Postgres's own rule
   (`relation_needs_vacanalyze`): vacuum a table whose dead rows pass `autovacuum_vacuum_threshold` plus
   `autovacuum_vacuum_scale_factor` times its rows (at most `autovacuum_vacuum_max_threshold`), or whose rows inserted
   since its last vacuum pass `autovacuum_vacuum_insert_threshold` plus `autovacuum_vacuum_insert_scale_factor` times
   its rows not yet frozen, and, whatever its settings, one older than `autovacuum_freeze_max_age` or
   `autovacuum_multixact_freeze_max_age`; analyze as doug-0144 does, never `pg_statistic` (Postgres's analyze skips it,
   so it was due again every minute). Each table's own settings come first; a TOAST table is vacuumed by its own rule,
   with its own settings or else its table's.
2. As autovacuum runs it: one statement per table, so the server's other queries take their turns between them;
   `VACUUM (PROCESS_TOAST false, SKIP_DATABASE_STATS)`; the TOAST tables after the tables; the database's oldest
   unfrozen transaction updated once after a round that vacuumed (`VACUUM (ONLY_DATABASE_STATS)`). A table due for
   both is vacuumed, then analyzed in a statement of its own, where autovacuum runs the two in one command: the event
   loop takes a turn between them. On a busy conversation's partition of 20,000 messages (analyzed on 3,000 rows,
   doug-0144 §4), the one statement held the loop 11 to 16 ms; apart, the vacuum takes 3.5 to 4.1 ms and the
   analyze 8 to 10.
3. A Postgres server is unchanged: its autovacuum does this.

## Consequences

- The built-in database's dead rows leave its tables and indexes as they do on a Postgres server, and its busy tables
  stop growing with the server's uptime.
- A vacuum runs on the event loop: after the busy minute, 4.9 ms for the outbox with its 7,504 dead rows, 2.5 ms for
  agent runs, under 1.5 ms for the rest; the check of what is due takes about 4 ms once a minute (2.4 ms with analyze
  alone).
- A table vacuumed and analyzed in the same round keeps what autovacuum's one command would leave: in that command too,
  the analyze writes the row counts of the table and of its indexes from its sample, over the vacuum's exact ones
  (checked on PGlite 0.5.8's Postgres 18.3 with a partial index, whose estimate differs most).
- Left out of autovacuum: its cost-based delay (one process with nothing to yield to inside a statement), skipping a
  table another session holds (there is no other session), and the multixact age's own lowering when multixact
  members run short (the setting is read as set).
