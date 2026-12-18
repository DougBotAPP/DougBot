# doug-0205: Finished work is kept for a time, and job slots follow the processor

Status: accepted, 2026-12-18. This instance's own. Extends ADR 0005 (the Postgres outbox) and
[doug-0145](doug-0145-built-in-database-vacuums-its-tables.md).

## Context

Two tables only ever grew: `outbox`, one row per job ever run, and `agent_run_steps`, one per step of every run with its
tool results. On a small server they end up as most of the database and of each backup.

A finished outbox row isn't only history: its `dedupe_key` keeps the same job from being queued twice. Deleting the row
of a welcome, a reminder or a push would let it go out again.

Apart from that, the number of jobs at once followed only memory, and only this process's. On a 2-CPU server with
memory to spare it rose until every job was slow, and a container could be killed for what its child processes held.

## Decision

- **Finished jobs** (`OUTBOX_RETENTION_DAYS`, 90 by default; 0 keeps them all; at least 30). `pruneFinishedJobs`
  (`packages/engine/src/retention.ts`) deletes done and failed jobs older than that which have no key, or whose kind is
  in `JOBS_ASKED_ONCE`: kinds whose key names one event that can't be asked for again. Any other kind is kept for
  good. A new kind is kept until someone adds it there.
- **Steps of ended runs** (`AGENT_RUN_STEPS_RETENTION_DAYS`, 0 by default: kept). `pruneRunSteps` deletes the steps of
  runs that ended before that, never the run, its messages, its cost or the audit trail, and never those of work still
  going on. Off by default because people read these steps ("Ver passos", a run's trace, operator reviews).
- Both run once a day in the workers, in small pages, one transaction each.
- **Job slots**: with no `OUTBOX_MAX_IN_FLIGHT_CEILING`, the ceiling is also 24 per CPU the container may use
  (`cpuBudget`: the cgroup's quota, which the runtime doesn't always count). The memory brake reads what the whole
  container holds less the file cache (`cgroupMemoryHeld`): what the kernel's limit counts.
- **Idle looks**: the polls that ask DougBot's relays for phone calls and mail wait longer each time they find nothing
  (up to 4 s and 30 s) and are quick again at the first find. The outbox keeps its one look a second: it is what
  answers a message whose notification was lost.

## Consequences

- PostgreSQL reuses the freed space; the files on disk don't shrink by themselves.
- A run past its retention still shows its answer, but not how it got there.
- A server that had more slots than 24 per CPU and worked well sets the ceiling by hand.
