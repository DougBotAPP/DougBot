# doug-0171: surgical plan control, account slots, guardrails, and per-agent context matrix

Status: accepted (2026-12-11). This instance's own. Extends ADR 0032 (computer brains), ADR 0041 and ADR 0059 (AI accounts on
computers), ADR doug-0003 (stand-in accounts and use order), ADR doug-0085 (routine brain), and ADR doug-0094 (turn failover).

## Context

Power users pay for several personal AI plans (Claude Pro/Max/Ultra, ChatGPT/Codex, Gemini, OpenCode Go, Z.ai, Kimi,
Cursor, Grok, Devin, and API keys) alongside DougBot. Managing those plans suffered from four gaps:

1. **Fragmented controls across three surfaces**: account limits in Settings, team routing on the agent page, and routine
   overrides on Routines, with nested dialogs per agent.
2. **All-or-nothing queue semantics**: every connected account behaved like a generic queue entry at `90%` (`STAND_IN_AT`)
   with no way to reserve capacity on a primary account for external terminal/IDE work, pause an account without revoking
   OAuth, or keep an account isolated for explicit assignments (e.g., an OpenCode Go key only for routines).
3. **No origin/agent/model boundaries per account**: background routines and bot-to-bot handoffs could consume the user's
   primary chat subscription.
4. **No per-agent default context brains or deterministic chain**: users had to override routines one-by-one and could not
   declare an agent-level handoff brain, follow the owner's active `#1` slot dynamically, or choose between hard-stopping vs.
   falling back to an API key at the end of a queue (`brain_chain`), especially on `system`-mode machines with `shared` plans.

Black-box "autopilot" LLM automation does not solve this: users want **explicit, deterministic, predictable control** over
which slot runs what, under which ceiling, and in which order.

## Decision

1. **Explicit numbered slots & account roles (`machine_accounts`)**:
   - `account_role` (`'queue' | 'isolated' | 'paused'`, default `'queue'`, in `EXTRA_COLUMNS`):
     - `queue`: numbered by `use_order` (`1` = **Conta #1 · Titular**, `2..N` = **Reserva #1..#(N-1)**), kept contiguous on role
       transitions (`setAccountPolicy`, `setStandInOrder`).
     - `isolated`: `use_order` is `null`; never chosen automatically by `standInAccount`, `chainStandIn`, or `nextAccountPlan`
       in queue mode. Runs only when explicitly targeted by an agent, routine, handoff, or a `custom` `brain_chain` step.
     - `paused`: soft-paused in DougBot without signing out on the runner; skipped by queues and immediately hands over (or stops
       with `plan_limit`) when pointed to.
   - `stand_in_model` (`text`, nullable): explicit model id/alias an account runs when acting as a stand-in, falling back to
     `STAND_IN_MODELS` for cross-brain handovers when null.
   - `policy` (`jsonb`, `MachineAccountPolicy`, owner-only like `stand_in_effort`):
     - `maxWindowPercent` (`10..100` integer or null): hard DougBot ceiling reserving `100 - maxWindowPercent`% for external
       use. Once `used >= maxWindowPercent`, `chainStandIn`/`resolveBrain` hands over to the next eligible reserve/chain step, or
       refuses with `plan_limit` when none can take over.
     - `allowedOrigins` (`("chat" | "routine" | "handoff")[] | null`): restricts run origins via `runOriginOf`.
     - `allowedModels` (`string[] | null`) and `allowedAgentIds` (`string[] | null`): optional allowlists.

2. **System-mode `shared` stand-in & runner keep-alive**:
   - In `chainStandIn`, a `system`-mode computer refuses stand-ins on non-`shared` logins (`shared: false`, matching
     `standInAccount`), while allowing `shared: true` accounts that the runner grants per turn (`AccountManager.grant`).
   - `machineAgents` includes eligible `shared` queue/context/chain accounts on `MachineAgent.accounts` so the runner's
     `keepAccount` preserves active backup/context CLI processes.

3. **Per-agent context brains & deterministic chain (`agents`)**:
   - `agents.routine_brain` (`jsonb`, `StoredContextBrain | null`, in `EXTRA_COLUMNS`): agent-level default AI for routine
     runs when the individual routine has no `routines.brain` (or legacy ronda model) override.
   - `agents.handoff_brain` (`jsonb`, `StoredContextBrain | null`, in `EXTRA_COLUMNS`): AI used when an agent answers a
     bot-to-bot consultation (`agent_consultations.target_run_id = run.id`).
   - `agents.brain_chain` (`jsonb`, `AgentBrainChain | null`, in `EXTRA_COLUMNS`):
     - `mode`: `"queue"` (optional `followPrimary: true` to track the owner's current `Conta #1` slot), `"pinned"` (synced
       with `agents.brain_account_pinned = true`), or `"custom"` (explicit `steps: { accountId, model?, effort? }[]`).
     - `end`: `"stop"` (hard stop at `plan_limit`, default) or `"api"` with `apiFallback: { model, credentialId? }` routed
       through `ModelGateway`.

4. **Unified Cockpit UI (`/org/$orgId/ai` & Settings › IA e uso)**:
   - `GET /organizations/{orgId}/ai-cockpit`, `POST /organizations/{orgId}/ai-cockpit/batch`, and
     `PUT /organizations/{orgId}/ai-accounts/{accountId}/policy` load and update accounts and the Agent × Context Matrix
     without per-agent modal waterfalls.

## Consequences

- Every guardrail is enforced mechanically on every run resolution (`resolveBrain`, `withRoutineBrain`, `chainStandIn`,
  `nextAccountPlan`, `agentAiState`), with zero LLM guesswork.
- Existing `account_stand_in` and `routine_brain` behaviors are preserved when `policy`, `routine_brain`, `handoff_brain`,
  and `brain_chain` are unset (`null`).
