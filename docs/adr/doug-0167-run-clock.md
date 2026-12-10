# doug-0167: Unattended runs see their clock and their step limit

Status: accepted (2026-12-09). This instance's own. Follows a harness audit against Claude Opus 5.5 (Anthropic's
"Unhobbling agent harnesses", 2026-12-08, and the `harness-audit` / `prompt-audit` checklists).

## Context

A model can't plan around a limit it can't see. A run on an API model stops at `maxToolTurns` (200 by default, less
once `stuck.ts` sets an end). Until this decision the run learned of that limit only two calls before it
(`WRAP_UP_NOTE`), and how long it had been working never. That mattered most for routines and other unattended runs:
at the cap a background run fails with `too_many_tool_calls`, and nobody is there to press Continuar. A run in a
conversation is different: someone is watching it, and it goes on by itself while its work goes well (ADR 0097
addendum 2026-11-20).

## Decision

1. **Before each model call, an unattended run on an API model reads one line:**
   `[Run clock: 5m12s working · step 13 of 200]` (`runClockLine` in `packages/engine/src/executor.ts`). The time is
   active time, waits left out (`activeMs`, the same count ADR 0121's safety net uses). "Unattended" means
   `run.background` or the executor's `unattended` (a routine, an issue, a consultation in the background).
2. **The line is appended after the newest message** (`appendUserText`), never written into `system`. The history stays
   append-only, so the cached prefix and the thinking blocks bound to it stay valid.
3. **Conversation runs and computer brains don't get it.** A person watches the first, and the second keeps its own
   session (Claude Code, Codex).
4. **`WRAP_UP_NOTE` stays.** With the clock, it becomes a reminder of a limit the run already knew.

## What the audit kept, and why

- **The turn-end judge** (`continuation.ts`) and `set_goal`'s checks run once, on the finished turn and against written
  criteria: the kind of check the guidance keeps.
- **`FOLLOW_THROUGH`'s "read real state before and after" and "check deliverables"** came in December 2026 from
  failures seen in real workspaces (doug-0112). Agents here run many models, not only Claude, so these lines are
  measured before they are cut (`eval/claude-parity.ts`, per model), never removed by default.
- **The order "skill → connected app → web → code" and the escalation families** carry product policy (doug-0074,
  doug-0080: cost, audit, a connector before the browser), not a guess about the model.
- **Narrow tools** hold permission, audit and `org_id` boundaries. They stay.
- **`auto-model.ts`** already sets depth through `effort`, per run, which is what the guidance asks for. Its levels are a
  measured value, re-swept when the model changes.
- **No boosters to remove:** the prompts have no "IMPORTANT/MUST/think step by step", and a CI test holds their size.

## Measured: not for conversations (2026-12-10)

`packages/engine/eval/run-clock.ts` sends three long requests to an agent in a DM, with the clock off and on
(`runClock: "all"`), step limit 12, Continuar on its own off, the real engine path, DeepSeek Flash, two rounds. Both
arms finished 5 of 6 requests (30 vs 31 of 34 pieces) and both said what was left every time. With the clock the run
made 32% more model calls and used 20% more input and 29% more output tokens, and met its limit 2 times against 1. No
gain, more cost: conversations stay off (`runClock` defaults to `unattended`). Re-run on each new model before changing
that.

## Left open

- A `report_problem` tool for unattended runs (a broken credential, a missing file), filed where a person already
  reads it and grouped by kind. Where it lands (the routine's ledger, the operator's API, the governance register) is a
  product decision.
- Re-sweeping `effort` and `maxToolTurns` on the current models, measured as cost per completed task.

## Consequences

- An unattended run's prompt grows by about 15 tokens per call.
- Routines can pace long work and hand off before the cap. What to watch: the share of routine runs that fail with
  `too_many_tool_calls`, and their cost per completed run.
