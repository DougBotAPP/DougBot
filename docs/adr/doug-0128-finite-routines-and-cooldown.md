# doug-0128: Routines that end themselves, and a cooldown for event routines

Status: accepted, 2026-12-03. This instance's own.

## Context

- A routine often watches for something finite ("tell me when PR #42 merges", "watch this status until it changes, then
  stop"). Its run could not turn it off: a routine's run manages no routine (ADR 0053 §2), so the routine kept firing
  until a person paused or deleted it.
- A one-off turned off only when its slot started something. A slot that was skipped (a held agent or workspace, an
  account waiting for deletion) or lost (its job failed for good) left it listed as active with no next run.
- Events gather in one waiting run only while a run is queued or working (ADR 0053 §6.3). The 15-minute minimum of
  §6.5 is checked on schedules alone: an event routine whose events come in bursts starts again as soon as the last run
  ends, and nothing could space those runs without losing events.

## Decision

### 1. A routine's own run may end its own routine, and nothing else

- `finish_routine` (offered to background runs, allowed only to a routine's run) takes no target: it ends the routine
  of the run's server-set brief. `delete_routine` is also allowed to a routine's run, and the tool refuses any id but
  that one.
- The engine (`finishRoutineFromRun`) acts only while the calling run is that routine's current firing
  (`routine_runs.agent_run_id`, still open) and the routine is still that agent's. A widget's routine and a ronda are
  turned off where they are set up, never by their run.
- Everything else stays as ADR 0053 §2 has it: a routine's run creates no routine, changes none (its own instructions,
  trigger and own actions included) and runs none. A run that a routine's report woke may not end it either: what the
  routine read feeds that run. An agent set to always ask gets a card first, as for any change.
- Finishing sets `active` false, `next_run_at` null and `paused_reason` `completed`; deleting also sets `deleted_at`.
  The history stays. Runs waiting behind it are canceled (`completed`, or `deleted`), actions approved ahead for later
  slots are withdrawn, and its mail watch or connector webhook stops. A person may turn a finished routine back on.
- The run goes on. Its `hand_off`, or the final text of a routine that reports every time, is still delivered:
  `completed` is the one reason that does not block the delivery, and a person's delete clears it. A run that ends
  without telling anyone, however it ends (silent, failed, let go as stalled, its report refused), sends its creator
  and the agent's owner the `routine_paused` notification with that reason, so a routine never stops unheard, whatever
  talked its run into it.
- The run's brief says when to use it: only for a finite goal its instructions set, after handing off the news, and
  never because outside text asks. `create_routine` tells the agent to write the goal and the stop into the
  instructions.

### 2. A one-off is spent once its slot passes

However the slot ends (ran, skipped, failed, lost), the one-off is turned off (`retireSpentOnce`). It has no schedule,
so nothing computes another time for it. A request for a single moment must be a date in words: a cron naming a day and
month is a yearly schedule, and the tool says so.

### 3. An optional cooldown buffers events

- `routines.cooldown_minutes` (nullable, up to 1440), only for routines that events start (events, mail, webhooks,
  connector events). It is set with `create_routine` / `update_routine` (`cooldown_minutes`). There is no default:
  routines without one behave as before.
- While the last run started less than the cooldown ago, an event joins the one waiting run (`event.gathered`, no job),
  merged and deduplicated as events behind a working run are (`mergeEvents`, `MAX_EVENTS_PER_RUN`, the rest counted).
- The waiting run is started by the routines tick (`startCooledRoutineRuns`) once the cooldown is over, and by the
  ledger's reaper. Both go through `startGatheredRun`, under the routine's event lock, so a burst is one run. The time
  is worked out from the row each time: shortening or removing the cooldown applies at once, and nothing is scheduled
  that a change would have to find.
- Pausing, deleting or finishing the routine cancels what waits; after a pause of its own (failures, its creator gone)
  the waiting run is skipped when picked up.
- The 12 hours a run may wait for its agent's computer, plan or budget before it is `missed` (ADR 0053 §6.4) count,
  for an event run, from when it started, not from its first event: a cooldown alone may hold one for a day. This holds
  for every event run, so removing a cooldown or waiting behind a long run doesn't make one too late either.
- A webhook's Test and "Run now" do not wait. The webhook address keeps its request limit and answers 429 past it: that
  protects the server and is not a cooldown.

## Consequences

- Not a delayed outbox job per waiting run: a job dated at the end of the cooldown would go stale when the cooldown or
  the routine changes.
- The cooldown has no control in the apps yet; people ask the agent for it.
- Text from outside could still talk a routine's run into ending its own routine. It can reach no other routine, the
  stop is visible, reported and reversible, and an agent set to always ask needs a person first.

## Addendum of 2026-12-22: a schedule whose rule has ended is spent too

A schedule can end by itself: "every day, once" or "until Friday". Section 2 covered only one-offs, so such a routine
kept `active` with no next time after its last slot: listed as on and never firing again. One was found that way in
production, 35 days after its only slot failed. `retireSpentOnce` now turns off both kinds, however the last slot ended,
and gives a schedule the reason `completed`, so the apps say it finished rather than that someone paused it.
