# doug-0257: A goal that outlives its run

Status: accepted, 2026-12-29. This instance's own. Builds on doug-0042 (the goal of a run), doug-0128 (routines that end
themselves), ADR 0053 (routines' unattended work) and doug-0256 (looking one step ahead).

## Context

A goal set in a run lives and ends with it (doug-0042). A result that takes days, like three approvals or a supplier's
answer, had no place: `follow_up` reaches 24 hours, a reminder does no work, and a routine repeats until someone stops
it. doug-0128 already lets a routine end itself when a finite goal is met, but only if whoever wrote its instructions
thought of it.

## Decision

`create_routine` takes a `goal` in place of a schedule or a trigger: the result in one line, one to three checks, and a
last day at most 60 days ahead (`lasting-goal.ts`). It makes an ordinary routine:

- It looks once a day, on weekdays at 9:00 unless told otherwise, and the schedule's rule ends on the last day, so it
  stops even if no run ends it.
- Its instructions carry the goal, the checks, what is known, and how to work: check each point at its source, take one
  next step, prepare what needs a person. Each run already reads the record of the one before.
- It speaks when something moved, someone has to act, or the last day is near. When every point is met it says so with
  the proof and calls `finish_routine`.

Everything a routine has applies unchanged: who may create one, the cap per agent, approvals for any change that asks,
the pause after repeated failures, its page in the app, and Undo. Asked twice, the first is found.

## Consequences

- No table, migration, permission or screen. A person sees, edits and stops the goal where routines are.
- One look a day costs one background run, also on days when nothing moved.
- A goal shared by several agents is still one agent's routine that hands work to the others.
