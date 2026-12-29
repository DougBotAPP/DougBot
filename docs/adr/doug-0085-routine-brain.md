# doug-0085: A routine's own AI (`routines.brain`)

Status: accepted, 2026-11-29. This instance's own. Builds on ADR 0053 (routines), ADR 0085 (routine management rights),
ADR 9004 §5 (ronda's own model) and doug-0004 (a WhatsApp number's own AI).

## Context

An agent's main brain is often a heavy, capable plan or frontier API model chosen for interactive conversations and
multi-step work. Its recurring routines — checking an inbox, updating a board widget, scanning a feed, sending a short
digest — frequently need a much lighter model or a specific API key so they neither burn plan windows nor run up token
bills, and so a widget or scheduled check can run on an API key even while the agent's computer is asleep.

Before this decision, only a ronda (`ronda.ts`) could carry a separate API `model` inside `routines.target`. Ordinary
and widget routines always ran on the agent's own brain, `routine_runs.brain` recorded `agent.brain` instead of the
effective brain at firing time, and `widgetAi` (`dashboards/refresh-fire.ts`) checked availability against the raw
agent even if a routine could think through an API key.

## Decision

1. **Storage (`routines.brain jsonb`, nullable)**
   - Added idempotently in `EXTRA_COLUMNS` (`packages/db/src/client.ts`) and mirrored in `packages/db/src/schema/work.ts`.
   - Never stored inside `routines.target`, because `syncWidgetRoutine` (`packages/engine/src/dashboards/refresh.ts`)
     rewrites `target` wholesale whenever a widget's title, prompt or schedule changes.
   - Shape (`RoutineBrainSetting` in `packages/engine/src/routine-brain.ts`):
     `{ brain, model, account, effort, credentialId? }`, or `null` when the routine uses its agent's own AI.

2. **Resolution (`withRoutineBrain`) and backward compatibility**
   - `RoutineBrief` (`packages/engine/src/routine-brief.ts`) carries `brain?: RoutineBrainSetting` alongside the legacy
     `model?: string` field from ronda targets.
   - `withRoutineBrain` (`packages/engine/src/routine-brain.ts`) replaces `withRondaModel` at all three resolution points:
     `executor.ts`, `brains/select.ts` (`resolveBrain`) and `ai-status.ts` (`agentAiState`). `withRondaModel` stays as a
     compatible alias delegating to `withRoutineBrain`.
   - When `brief.brain` is present, `routineThinker` applies the routine's brain, model, effort, credential or computer
     account (resolving the account's computer and owner when the agent is the workspace's Right Hand). When only
     `brief.model` is present, it continues to resolve as `{ brain: "model", model: brief.model, credentialId: null }`.
   - The Right Hand's `opening` ronda (`packages/engine/src/routines.ts`) carries `brief.brain` or `brief.model` like
     any other slot (amended 2026-12-29, ADR 9005 §4). It first omitted both to think with the agent's own AI, and a
     spent plan then held every slot of the day.
   - `startRoutineRun` records the effective brain kind in `routine_runs.brain` at creation time, and `usage_records`
     naturally record the model resolved by `ModelGateway` for that run.
   - `widgetAi` (`packages/engine/src/dashboards/refresh-fire.ts`) applies the routine's effective brain before checking
     `backgroundAiState` / `rightHandWorkAi`, so a widget routine set to an API model runs even when the agent's
     computer is offline.
   - When `agentId` changes in `updateRoutine`, a routine brain bound to the previous agent's computer/account is
     cleared (`brain: null`), while a workspace-valid API model override is revalidated or cleared if incompatible.

3. **Permissions**
   - Anyone with `ownsOrManagesAgent` (`agentBrainAccess`) may choose any AI available to that agent: plans, accounts,
     API models, custom endpoints and effort.
   - Someone who only manages the routine (`managesRoutinesOf` or the routine's creator, without `ownsOrManagesAgent`)
     may switch the routine to any API model available in the organization (`brain: "model"`) or adjust `model`/`effort`
     within the exact `brain` and `account` already configured on the agent, without switching to another person's plan
     or computer account.

4. **API, tools, undo and UI**
   - App routes `GET / PUT / DELETE /organizations/{orgId}/routines/{routineId}/brain` in
     `apps/server/src/routes/app/routines.ts`, audited as `routine.brain_changed`.
   - `RoutineView` exposes the routine's effective `brain` (`kind`, `machineName`, `own`, `model`, `effort`) so lists
     and strips show whether a routine uses its agent's AI or its own without extra round-trips.
   - `create_routine` and `update_routine` (`packages/engine/src/schedule-tools.ts`) accept an optional `model` override
     (or `"agent"` / `null` to return to the agent's AI), and `ROUTINE_FIELDS` (`packages/engine/src/agent-undo.ts`)
     tracks `brain` for undo snapshots.
   - Web (`apps/web/src/pages/RoutinesPage.tsx`) and mobile (`apps/mobile/src/features/routines/`) offer a clear toggle
     between *"Usar a IA do agente"* and *"Escolher IA para esta rotina"*, reusing `ModelPicker` / `BrainTarget` on web
     and native picker sheets on mobile, while respecting Simple Mode (`doug-0045`).

## Consequences

- High-frequency routines and dashboard widgets can run on fast, inexpensive models without changing the agent's main
  brain or waiting on an offline computer when using an API key.
- Routine creators without full agent ownership can save tokens with workspace API models or lighter tiers of the
  agent's existing plan, without gaining access to other people's connected plan accounts.
