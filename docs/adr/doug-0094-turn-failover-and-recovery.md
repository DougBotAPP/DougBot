# doug-0094: Turn failover, post-work recovery, and empty-turn retry

Status: accepted, 2026-11-29. Extends `doug-0003-accounts-stand-in.md`, `0032-agent-engine-brains.md`, and
`0097-continuation-controller.md`.

## Context

When a provider fails mid-turn or before a turn produces an answer, the engine previously handled only a narrow subset
of failures:

- Computer brains (`claude_code`, `codex`, `opencode`, `antigravity`) only switched accounts after starting work on
  `plan_limit`, and only within the same CLI. Auth refusals (`not_logged_in`, 401/403), 5xx/overloaded errors, network
  drops, timeouts, and CLI crashes ended in `interruptedAfterTools` or failed immediately even when another account in
  the owner's `use_order` was healthy.
- Model brains (`brain = "model"`) had no configured backup model chain (`agents.backup_models`), and on the Doug a
  401/402 refusal on the workspace API key set a single `standInRefused` flag that also blocked fallback to `house-ai`.
- Zero-step empty turns (no text, no tool calls) either went through `ANSWER_NUDGE` on the same broken model or failed
  immediately on channel routine tasks (`viaRoutine`) without trying a backup.
- Codex (`codex exec` and `codex app-server`) did not promote post-tool `commentary` text when `final_answer` was
  empty, and OpenCode's silence timer did not grant grace for the provider's first `_meta["opencode/retry"]` event.
- Mirrored WhatsApp DMs leaked transient status notes (`plan_account_moved*`, `provider_wait_*`, `provider_unavailable`,
  `brainInterrupted`, `usageWait`, `ack`) while the engine retried or failed over.

## Decision

### 1. Failure taxonomy and temporary provider cooldowns

- `packages/engine/src/turn-failure.ts` defines a single taxonomy (`TurnFailureCause`): `rate_limit`, `usage_limit`,
  `authentication`, `server_error`, `provider_unavailable`, `network`, `timeout`, `cli_crash`, `context_overflow`,
  `empty_reply`, `budget_exceeded`, `person_limit`, `canceled`, and `unknown`.
- `CONTINUE_AFTER_WORK_CAUSES` (`rate_limit`, `usage_limit`, `authentication`, `server_error`, `provider_unavailable`,
  `network`, `timeout`, `cli_crash`) may fail over after tools ran; `PRE_WORK_FAILOVER_CAUSES` additionally includes
  `empty_reply`. `budget_exceeded`, `person_limit`, `canceled`, `context_overflow`, and `unknown` never trigger
  failover.
- `packages/engine/src/brains/select.ts` maintains an in-memory failure cooldown (`PROVIDER_FAILURE_HOLD_MS = 10 min`,
  exponential backoff 5–60 min for authentication refusals) keyed by account (`accountFailureKey`) or API model
  (`apiFailureKey`), consulted by `standInAccount`, `chainStandIn`, `nextAccountPlan`, and `whatsappStandIns`, and
  cleared immediately on a successful turn (`clearProviderFailure`). `plan_limit` continues to use its reset-based
  `notePlanLimit` cache.

### 2. Post-work failover, structured work steps, and `agents.backup_models`

- **Schema**: `agents.backup_models jsonb` is added via `EXTRA_COLUMNS` in `packages/db/src/client.ts` and declared in
  `packages/db/src/schema/agents.ts` (`{ model: string; credentialId?: string | null }[] | null`).
- **Structured handoff**: `capturedStepsSince` in `packages/engine/src/executor.ts` reads `agent_run_steps`
  (`tool_call` + `tool_result`) and `team_actions` from `turnStepSeq` onward, caps at 20 steps (~300 chars each,
  sanitized with `neutralizeUntrusted` + `maskCredentials`), and formats them in `interruptedTurnPrompt` as a
  `[work steps] ... [end work steps]` block instructing the backup not to repeat completed actions and to verify
  interrupted actions first.
- **Cross-brain computer failover**: `moveToNextAccount` accepts any `TurnFailureCause` and can switch across CLIs in
  the owner's `use_order` (`chainStandIn` with `exclude`) into a fresh session, recording `brainSessionId`,
  `agent_runs.brain`, and `transcript.failoverTried` (capped at 1 failover per `(turn, account)`). For the Doug only,
  when no computer account can continue, post-work failover may fall back to the workspace API key or `house-ai`
  (`keyStandInRefused` and `houseStandInRefused` are tracked separately so a 401/402 on the workspace key still falls
  back to `house-ai`).
- **Model-brain failover**: `failoverModelBrain` walks `agents.backup_models` (and `house-ai` for the Doug) through the
  Model Gateway (`deps.gateway`), preserving completed `tool_use`/`tool_result` pairs in `transcript.messages` and
  dropping only a dangling unanswered `tool_use`.
- **Same-run external deduplication**: `checkTeamAction` in `packages/engine/src/team-actions.ts` includes
  `team_actions` recorded by `ctx.runId` once `agent_runs.transcript.failedOver` is true (or `failoverTried` is
  non-empty), preventing a backup in a fresh session from repeating external writes/sends.

### 3. Single automatic retry for zero-step empty turns

- When a turn ends with 0 executed steps and no output (`executedCountInTurn === 0 && !text && !anythingPosted && !silent`),
  `executor.ts` retries **once** (`transcript.emptyRetried`), preferring an eligible backup (`moveToNextAccount` or
  `failoverModelBrain`) in a fresh session with the original prompt (no `ANSWER_NUDGE`), or retrying once on the same
  model when no backup is available. A second consecutive empty turn fails immediately with `empty_reply`.
- **Exemptions**: turns that do not require an answer (`policy.mayPass`, `NO_REPLY`/`wantsQuiet`, `transcript.passed`,
  `reacted`, `mediaSent`, `reported`, background routine silence), compactions, plan-only turns (`onPlan` / `planMode` /
  mission plan waits), and user cancellations (`isCanceled`) never trigger empty-turn retry. Channel tasks
  (`viaRoutine` with `background = false`), threads, and DMs are included.
- `ANSWER_NUDGE` in `packages/engine/src/continuation.ts` remains for turns that executed steps (`executedCountInTurn > 0`)
  or emitted only `NO_REPLY` when directly addressed.
- `packages/engine/src/whatsapp/agent.ts` extends `thinkOnce` for `brain = "model"` (trying `agents.backup_models` and
  `house-ai` through the Model Gateway on eligible failures, never on budget/person limits) and retries an empty
  response once inside `ask()` (backup first, then same model), throwing `PermanentJobError` on the second empty so
  `handOver` triggers immediately.

### 4. Runner recovery improvements (protocol-compatible)

- **Codex** (`apps/server/runner/brain-codex.ts`, `brain-codex-app.ts`): tracks `finalAnswer` separately from
  `postToolCommentary` (cleared on tool start/completion, whitespace discarded) and promotes post-tool commentary when
  the turn finishes with no `final_answer`; enriches error events with existing optional `cause`, `httpStatus`, and
  `worked` fields (no runner protocol bump required beyond v72; older runners remain compatible).
- **OpenCode** (`apps/server/runner/brain-opencode.ts`): reads `_meta["opencode/retry"]` on ACP session updates; the
  first retry extends the silence window to `max(silenceMs, delayMs * 1.2)`, while repeated timeout retries do not
  reset the clock and fail fast with `code: "timeout"` and `worked`.
- **Claude Code** (`apps/server/runner/brain.ts`): exposes `worked` on `ClaudeStreamParser` and attaches `worked: true`
  to `not_logged_in`, `claude_failed`, and `brain_stalled` events when tools ran.

### 5. Clean external chat status during retries

- `cardLine` in `packages/engine/src/whatsapp/contacts.ts` returns `null` for transient failover, wait, ack, and
  interruption metadata (`brainUnavailable`, `brainInterrupted`, `usageWait`, `stepLimit`, `ack`, `retrying`, and
  transient `bodyCode` values `provider_unavailable`, `provider_back`, `provider_failover_moved`, `brain_unavailable`,
  `provider_wait_*`, `plan_account_moved*`, `computer_dropped*`). Explicit user cancellations (`canceled` without
  `retrying`) remain preserved.

## Invariants and boundaries

- **No double execution**: completed tool calls, external sends (`team_actions`), and approvals are carried or
  deduplicated, never re-executed.
- **Approvals always win**: `suspendedByBridge` (`waiting_approval` / `waiting_input`) is checked before any failover
  or failure handling.
- **Account and billing boundaries**: `brain_account_pinned = true` strictly disables failover; accounts with
  `serves = "owner"` are never selected for another owner; regular agents on plan accounts never fail over silently to
  paid API keys; `BudgetExceededError` and `PersonLimitError` never trigger failover; every API model call goes through
  the Model Gateway.

## Consequences

- Provider outages, rate limits, auth expirations, network drops, timeouts, and single empty responses recover
  transparently without losing completed work or polluting WhatsApp DMs with internal status noise.
- Failure cooldowns are held per server process in memory (consistent with `notePlanLimit`), resetting cleanly on
  restart or on the next successful turn.

## Addendum 2026-12-29: a wait at the limit ends the look

The accounts a run tried (`failoverTried`) are kept once per turn and account, so one look never loops. The mark also
outlived the wait. A run parked at its plan's limit and woken with nothing back yet stopped at the mark, never asked its
reserves again, and parked until its own account's reset alone, though a reserve renewed hours before. Parking at the
limit now clears the mark, as the wait for a provider's outage already did: the next look asks the whole order, and the
wait follows the first account to have room. A turn only its own account may finish keeps it.

## Addendum 2026-12-29: a passing failure with no known words

A CLI's failure the runner marks `retryable`, with no cause and in words `classifyTurnFailure` doesn't map, read as
`other`: the run waited it out as a provider outage without asking the next account of the order. It now reads as
`provider_unavailable`, before and after the turn worked, so the order is walked first and the run waits only when no
account can take it. Safety refusals, the codes that never fail over and failures not marked `retryable` stay as they
were, and so do pinned agents.
