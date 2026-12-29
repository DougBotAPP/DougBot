# doug-0203: The boot's own schema statements run once per version

Status: accepted, 2026-12-18. This instance's own. Extends ADR 0009 (migrations) and ADR 0005.

## Context

What this instance adds to the original schema lives outside Drizzle's journal, as about 780 idempotent statements
(`EXTRA_COLUMNS`, `packages/db/src/client.ts`) that every boot ran again, whether or not anything had changed. An
`alter table … add column if not exists` that does nothing still takes `ACCESS EXCLUSIVE` on its table. On a live
database it waits behind any long read, and every query that arrives next waits behind it: a restart could stop the
workspace for as long as someone's report ran. With no `lock_timeout`, nothing ended that wait.

## Decision

- `applyExtraSchema` keeps, in `drizzle.__extra_schema`, the hash of the statements and of the journal they ran on.
  The same hash at the next boot: nothing but the data repairs (`update`, `with`) runs. Those read what older code may
  have written since, so they are never skipped, and they take no table lock.
- A new hash: every statement runs in order, each in its own transaction with `set local lock_timeout` (5 s). One that
  can't get its lock gives way, so the queries behind it go on, then tries again and logs that it is waiting. It never
  gives up: a server that ran without a column its code reads would fail later and worse.
- The record is deleted before the statements and written after the last, so a boot cut in the middle runs them again.
- PostgreSQL and the built-in database follow the same path.

## Consequences

- A restart on the same version takes no exclusive lock. A version that changes the statements takes each one for a
  moment.
- A column removed by hand from a database that already has the record isn't made again by a restart. Delete the row in
  `drizzle.__extra_schema` and restart.
- Drizzle's numbered migrations run as before, in their own transaction and with no `lock_timeout`: they are run once,
  by `migrate`, and one interrupted halfway is worse than one that waits.

## Plan usage index (2026-12-26)

The usage ledger receives writes during upgrades. Its account index belongs to the extra schema hash and builds
concurrently outside the statement transactions, under the same migration lock. A retry reuses a valid index or
replaces an invalid build before recording the hash.

The key groups calls by workspace, account (computer for a terminal login) and UTC day. Exact time, computer,
CLI and sign-in checks still apply because an account and a computer can share a UUID. The previous timestamp
index is retired concurrently once the daily index is valid.
