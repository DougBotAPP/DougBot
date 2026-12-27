# doug-0093: Stable CLI sessions, live setters and pre-turn compaction

Status: accepted. This instance's own. 2026-11-29. Builds on ADR 0032 (computer brains), ADR 0086 (agent context
window), doug-0038 (parallel work), doug-0052 (smart routing), doug-0056 (conversation sessions) and doug-0068 (an
agent as a CLI session).

## Context

Computer-brain sessions (Claude Code, Codex and ACP CLIs) lose continuity and prompt cache for four avoidable reasons:

1. **Per-turn model and effort switching.** On plan brains, "Automático" (doug-0052) picked a model tier and effort on
   every turn, and Claude Code's runner included `model` and `effort` in its process signature (`BrainManager.signature`).
   Each change restarted the CLI process, reconnected the MCP bridge and split the provider's prompt cache.
2. **Volatile prompt keys and no-op profile saves.** `sessionFor` discarded a conversation's native CLI session after
   an hour of silence (`SESSION_IDLE_MS`), after 150k summed turn tokens (`SESSION_MAX_INPUT_TOKENS`, which summed every
   API call of a multi-step turn rather than measuring context occupancy), or whenever `promptKey` changed due to
   volatile context (`teamMemory`, teammate metadata, skills list). No-op profile and brain saves still emitted
   `publishMachineAgentsChanged`, causing unnecessary runner churn.
3. **Fixed assumed context windows and coerced missing usage.** `autoContextFor` forced a 200K ceiling on Claude Code
   and Codex even when the user left context limit on "Automático". Missing token usage was coerced to zero in both the
   Codex app-server mapper and `sessionFor`.
4. **No pre-turn compaction or safety brakes.** Codex app-server never triggered `thread/compact/start` before turns
   approaching the reported window, and there were no brakes to pause automatic compaction when repeated compactions
   failed, timed out or failed to reduce context occupancy. Provider retries were not surfaced to the engine.

## Decision

### 1. Fixed model per agent on plan brains

For computer/plan brains (`brainOf(agent.brain) !== "model"`), per-turn tier switching by the "Automático" judge is
disabled (amending doug-0052). When `brainModel` is `"auto"` (or legacy `"auto"` rows), the run resolves to a fixed
model for the plan (`pinnedPlanModel(kind)`: `opus` on Claude Code, the account default on Codex) and a fixed effort
(`pinnedPlanChoice(kind)`: `medium` on Claude Code, `high` elsewhere), each set by the addenda below. Stand-in accounts
continue to act only for plan usage limits and provider errors.

### 2. Live model and effort setters without process restarts

- **Claude Code (`apps/server/runner/brain.ts`).** `model` and `effort` are removed from `BrainManager.signature` for
  standard sign-ins and API keys (for coding plans with `planKey`, the signature keeps the structural `accountSettingsEnv`
  endpoint/mapping so a model switch that changes `ANTHROPIC_BASE_URL` or settings env still restarts cleanly). When a
  warm process is reused with a different model or effort, `ClaudeProcess` runs a one-time `initialize` control
  handshake and applies `set_model` and `apply_flag_settings({ effortLevel })` over stdin `control_request` /
  `control_response`. Only those allowlisted subtypes are sent; incoming `control_request` frames from the CLI continue
  to be refused in delegated mode (`refuseControl`). If a CLI rejects or times out on a control request, the runner
  marks that CLI version as unsupported for live setters and transparently restarts the process with CLI flags.
- **Codex app-server (`apps/server/runner/brain-codex-app.ts`).** Already excludes `model`, `effort` and `speed` from
  its process signature and applies them per turn on `turn/start`.

### 3. No-op profile saves and `standingKey`

- `updateAgent`, `editAgent` and `setAgentBrain` detect no-op saves (normalized field comparison) and skip database
  writes, audit entries, cache invalidation and `publishAgentsChanged` / `publishMachineAgentsChanged`.
- When `setAgentBrain` changes only live-applied settings (`brainModel`, `brainEffort`, `brainSpeed`), the server
  publishes `publishAgentsChanged` for the UI without publishing `publishMachineAgentsChanged` to runners.
- `teamMemory` moves out of `system[1]` into a per-turn block. `standingKey` hashes only permanent instructions and
  real access (`system[0..2]` without `teamMemory`, `repositories`, `browsers`, granted scopes and personal connection
  owner), excluding `teamMemory`, teammates' metadata and the skills list. Existing pre-deploy sessions with a `NULL`
  `standing_key` fall back to `promptKey` on their first turn and persist `standing_key` going forward.

### 4. Structured session-start and config-restart counters

- The engine tracks in-memory counters and logs structured lines (`[session] started provider=... reason=... count=...
  agentId=... sessionId=...`) for every new session (`new-session`, `configuration-change`, `missing-session`,
  `retired-session`, `provider-switch`, `account-switch`, `manual-reset`, `parallel-work`, `background-run`), carrying
  no conversation text.
- Both Claude Code and Codex app-server runners count and log structural process restarts
  (`cli_config_restart reason=configuration-change fields=... count=...`), naming only differing signature keys and
  never secrets or message content.
- `BrainSession` carries an optional `replacedFrom: { sessionId, reason }` contract so session-replacement handoff hooks
  can attach cleanly without duplicating replacement logic.

### 5. Pre-turn compaction, brakes, retry notices and real windows

- **Runner protocol `73` (`SESSION_COMPACTION_PROTOCOL = 73`).**
  - `BrainTurnRequest` adds optional `compactFirst?: boolean` and `compactionTimeoutMs?: number`, sent only when
    `machine.protocol >= 73`.
  - `WireBrainEvent` extends `usage` with optional `lastContextTokens` (last API call's context occupancy, not the turn
    sum) and `contextWindow` (provider-reported window), and adds `provider_retry` and `compaction` events.
  - Claude Code extracts `lastContextTokens` from the last main `assistant` message's usage, `contextWindow` from
    `modelUsage`, emits `provider_retry` on `system/api_retry` and `compaction` (`trigger: "native"`) on
    `system/compact_boundary`.
  - Codex app-server extracts `lastContextTokens` (`last.totalTokens ?? last.inputTokens`) and `contextWindow`
    (`modelContextWindow`) from `thread/tokenUsage/updated`, omits `usage` when no usage arrived instead of emitting
    zeros, runs `thread/compact/start` before `turn/start` when `compactFirst` is set (returning `no_turn` to
    `turn/steer` while compacting, interrupting on timeout and proceeding to the user turn), emits `provider_retry` on
    `error` notifications with `willRetry: true`, and emits spontaneous `compaction` on `contextCompaction` /
    `thread/compacted`. `codex exec` emits `compaction` with `status: "unsupported"` when `compactFirst` is set.
- **Persistent per-session budget (`brain_sessions`).** Created via `EXTRA_COLUMNS` (`packages/db/src/client.ts`) with
  `org_id` and classified in `RESET_ERASES` (`workspace-reset.ts`), keyed by `brainSessionId`. Separate from
  `agent_cli_sessions` (doug-0068, which holds one conversation binding per `(org, agent, conversation, brain)` for
  `cli_session`-enabled agents and drives `cli_session.review`) so compaction budgets work uniformly for all computer
  brains, parallel runs (doug-0038) and stand-in accounts without interfering with binding uniqueness or review jobs.
- **Ownership table and state machine (`packages/engine/src/brains/compaction.ts`).**
  - `claude_code` → `"native"`; `codex` (protocol ≥ 73) → `"events"`; `antigravity` → `"handoff"` (rotates to a new
    `brainSessionId` with `retired-session`, updating `agent_cli_sessions` if bound); all others and runners < 73 →
    `"unsupported"`.
  - Pre-turn estimate: `lastUsedTokens + ceil(inputChars / 4) >= 0.8 * window` (or `compactionPending` from retries).
    In events mode, an incoming turn estimated at 5% of the window or more lowers the trigger to 72%.
    This reserves room for tool results while keeping the growth checks and failure brakes.
    Never guesses a fixed window: `autoContextFor` returns `null` for `claude_code` and `codex` (amending ADR 0086);
    missing usage stays `null`, never `0`.
  - Brakes: 2 consecutive compactions leaving occupancy ≥ 70% pause auto-compaction and deliver a quiet
    `context_compaction_ineffective` notice (reset when occupancy drops < 70%); 2 consecutive failures/timeouts pause
    auto-compaction and deliver `context_compaction_stopped` (reset on successful compaction or occupancy < 80%); a
    minimum growth guard (`max(1024, floor(window * 0.05))`) prevents back-to-back compactions without real growth.
  - On the 3rd provider retry in the same turn, a quiet `provider_retrying` notice is delivered once; if context
    occupancy is ≥ 50% and the provider supports requested compaction or handoff, `compaction_pending` is set for the
    next turn.
- `sessionFor` removes the 1-hour idle cut (`SESSION_IDLE_MS`) and the fixed 150k summed-token cut
  (`SESSION_MAX_INPUT_TOKENS`).

## Consequences

- Backward compatible with runners on protocol < 73: the server withholds `compactFirst`/`compactionTimeoutMs`, treats
  those runners' compaction mode as `"unsupported"`, and accepts `usage` events without `lastContextTokens` or
  `contextWindow`.
- Older Claude CLIs that reject or ignore `control_request` live setters fall back to restarting with `--model` /
  `--effort` without failing turns.
- Existing `agent_cli_sessions` bindings (doug-0068) and `conversation_sessions` ("Nova sessão", doug-0056) continue to
  work unchanged; rotating a session in `"handoff"` mode also updates any active `agent_cli_sessions` binding.
- Rollback is safe: `brain_sessions` is additive via `EXTRA_COLUMNS`, and older servers ignore the new runner events.

## Addendum 2026-12-03: flagship quality defaults for computer brains

Running Claude Code through DougBot with `brainModel === "auto"` + `brainEffort === "auto"` previously pinned `sonnet` + `medium`, while explicit fixed flagship choices (e.g., selecting Fable 5.2 after `auto`) defaulted effort to `medium`. Together those caused visible reasoning and craftsmanship shortfalls relative to a direct Claude Code session.

- **Automático parity default**: "Automático" now uses tier `large` and effort `high`, and `pinnedPlanModel("claude_code")` returns `"opus"` (matching direct flagship quality while preserving per-agent prompt cache stability). The effort on Claude Code changed again on 2026-12-22 (below).
- **Fixed Claude Code effort default**: `fixedModelDefaultEffort("claude_code")` returns `"high"` when transitioning from `"auto"` effort to a fixed model in `modelInput()` and `BrainDialog` (`saveModel`), instead of falling back to `"medium"`. Other providers keep `"medium"`.

## Addendum of 2026-12-22: "Automático" thinks at `medium` on Claude Code

Most of what a person waits for is Claude writing: over 21 days, 682 answers of Opus took a median of 22.6 s, 15.5 s of
it output, and 69% of an answer's tokens are thinking. The effort sets how much of that there is.

The addendum of 2026-12-03 raised the effort to `high` to match a direct Claude Code session. Claude Code's own default
is now `medium` for Opus 5.5 and later, Sonnet 5.5 and later, Fable 5.2 and Haiku 5.5, so matching it means `medium`.
Two measurements on Opus 5.6 say nothing is lost:

| | `low` | `medium` | `high` |
|---|---:|---:|---:|
| 30 requests of real kinds, three times each: time against `high` | ×0.74 | ×0.81 (0.75 to 0.88) | 1 |
| the same: blind grade against `high`, 0 to 1 | +0.056 | +0.052 (−0.012 to +0.114) | 0 |
| the same: tests the answer's code must pass | 6 of 6 | 6 of 6 | 6 of 6 |
| 48 cases on the engine's own prompt and tools (`eval/routing.ts`), three times each | 135 of 144 | 135 of 144 | 135 of 144 |
| the same: median time | 8.6 s | 8.8 s | 11.0 s |

- `pinnedPlanChoice(kind)` replaces `CLI_SESSION_CHOICE` and `PINNED_PLAN_CHOICE`, which said the same thing twice:
  `medium` on Claude Code and `high` on every other brain, which weren't measured.
- `low` answered a little worse than `medium` on research (−0.085), so it stays for a short question alone
  (`READ_ANSWER_EFFORT`).
- An effort a person chose is never changed, nor what a fixed model starts with (`fixedModelDefaultEffort`): only Opus
  was measured, and that choice is on the screen for the person to change. A run waiting on an approval ends with the
  effort it began with.
- A process warmed while a person types (docs/adr/doug-0095-idle-cli-sessions-and-process-cleanup.md) is asked for with
  the turn's own model, effort and speed. "Automático" went to the computer unresolved, so the turn never matched it and
  the process was thrown away.

## Optional ephemeral Codex threads

Set `DOUGBOT_CODEX_EPHEMERAL=1` in the environment of the computer running the runner, then restart the
runner. Start a new conversation when changing this policy. Existing saved thread references remain intact.
In the default mode the runner can resume durable threads across restarts.

The opt-in mode uses [ephemeral app-server threads](https://developers.openai.com/codex/app-server/)
and [ephemeral exec](https://developers.openai.com/codex/noninteractive/). The live process can reuse a thread
across turns. When it exits, a required resume reports `session_not_found` for the normal handoff path.
One-shot exec cannot keep a warm thread. Rebuilding context after eviction can cost extra tokens.

This controls local Codex thread persistence. It leaves DougBot history intact and makes no guarantee about
account-side history or retention.

## Addendum 2026-12-23: light turns think at low effort

A greeting, thanks or a short question on "Automático" runs at low effort on Claude Code, the right hand's included.
The model stays the session's. Changing effort between turns was measured to keep the prompt cache on Claude Code.

## Addendum 2026-12-23 (2): the right hand on a small plan

The right hand answers for the whole workspace, so on a US$20 Claude plan it meets the five-hour window first. There
(`pro`, its account's or the computer's own sign-in) its "Automático" is the medium tier (`rightHandOnSmallPlan`).
Measured on a real plan, three runs of each of five tasks: the medium tier passed the same checks as the flagship, in
29 s against 43 s on the right hand's own eight messages, for US$ 0.149 against US$ 0.319 at API prices. Larger plans,
the other agents and a model someone chose stay as they were.

## Addendum 2026-12-26 · Automatic effort by task

Claude Code and Codex can change effort without restarting the session. At the start of a run,
`taskEffort` uses the existing short-answer decision, the person's request, mission membership and a
retry after failure. The transcript keeps that choice through waits. The model stays pinned and the
decision adds no judge call. A small plan for the right hand or a plan at its usage notice caps
automatic effort at medium. Explicit levels still take precedence, including on a fallback account.
The usage and approval gates apply independently.
