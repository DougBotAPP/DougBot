# 0003. Tests run on in-memory PGlite with pgvector

- Status: Accepted
- Date: 2026-10-14

## Decision

- Tests use PGlite (PostgreSQL in WebAssembly) in memory via `packages/db/test/pglite.ts` (`createTestDatabase`), with all migrations applied and the pgvector extension loaded (`@electric-sql/pglite-pgvector`).
- `bun test` needs nothing but Bun: no Docker, no local Postgres, no `.env`. `testConfig()` supplies a fixed test secret.
- Setting `TEST_DATABASE_URL` runs the same suite against a real PostgreSQL server (one throw-away database per test, copied from a template migrated once on that server). CI's `test-postgres` job does it, on the PostgreSQL 18 of `docker-compose.yml`, for the suites about migrations, locks, leases and concurrent writes. A test that needs two connections skips itself without the variable, and `scripts/check-ci-tests.test.ts` keeps it in that job.
- No network and no model calls in tests: the model provider is an interface with a fake (`@dougbot/providers/testing`). In-memory adapters stand in for pub/sub, presence and rate limiting; the Postgres LISTEN/NOTIFY pub/sub is tested on PGlite directly.
- Code depends on the driver-agnostic `Database` type.

## Consequences

- PGlite versions are pinned exactly (`@electric-sql/pglite` 0.5.8 with `pglite-pgvector` 0.0.9, whose peer dependency requires that exact version). Upgrade them together.
- Each test file creates fresh databases, loaded from a template migrated once and kept in a temporary file named after the migrations (so test files running in separate processes share it). Shared fixtures (`packages/engine/test/fixtures.ts`, `apps/server/test/harness.ts`) keep tests short.
- Raw SQL results differ by driver (array vs `{ rows }`); use `rowsOf()` from `@dougbot/db`.

## Addendum, 2026-12-25: one engine per test file

Most of the backend suite's time went to starting engines: about half a second of CPU for each of some ten thousand
tests, most of them shorter than that. `createTestDatabase` now hands a closed test's engine to the next test of the
same file, once it is again what the template left: the rows written are gone, sequences and the planner's figures are
back. Each test still calls `createTestDatabase` and `close`, and a query after `close` is refused as before.

An engine is closed, never handed on, when undoing it wouldn't be certain: a statement that changes the schema, a
setting, a listener, an advisory lock or statistics (`undoneByReset`), a PGlite method other than a query, or a change
to the rows the migrations made. At most one waits between two tests, so memory stays as it was.
