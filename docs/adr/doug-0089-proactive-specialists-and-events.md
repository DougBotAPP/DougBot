# doug-0089: Proactive specialists, zero-LLM sensors, domain events and 1-click proposals

Status: accepted, 2026-11-29. This instance's own.

## Context

Previously, autonomous proactive sweeps ("Acompanhar sozinho", ADR 9004 and ADR 9005) were concentrated in the workspace's Right Hand (`right_hand`), while specialist agents (Sales, Support, Marketing, Finance, Operations, Tech) waited for direct @mentions or rigid cron schedules. In addition:

1. **Blind spots in `rondaChanges`**: The deterministic pre-check (`packages/engine/src/ronda-changes.ts`) only read channels/DMs, tasks (`issues`), failed routines, pending approvals, and personal email. It did not see **Boards (`kanban_cards`)**, **WhatsApp conversations (`whatsapp_chats`)**, **Calendar events & proposals (`calendar_events`, `calendar_proposals`)**, **Approval Portal client feedback (`portal_posts`)**, **shared team mailboxes**, or **24–48h task look-ahead**.
2. **Lost window on failed or quiet rondas**: When a ronda run failed (`status = 'failed'`) or was skipped below the worth threshold (`code = 'ronda_quiet'`), advancing `since` to that failed/skipped timestamp could cause overdue tasks or stale cards to drop out of the next check.
3. **Few internal `ROUTINE_EVENTS`**: Event-driven routines could only subscribe to external webhooks (`github.pr_opened`, `sentry.issue_created`, `frameio.*`, `telegram.message`), `deploy.succeeded`, and `issue.created`. Common workspace events — a card stalling on a board, a client requesting changes in the portal, a WhatsApp lead going unanswered, or a meeting about to start — could not trigger routines.
4. **Plain-text routine hand-offs**: Routine and ronda reports (`hand_off`) could only post text (or wake the agent), without structured 1-click proposal cards for the human to approve or dismiss right from the message or lock-screen push notification.

## Decision

### 1. Zero-LLM Ronda Sensors & Resilient Window (`ronda-changes.ts`, `ronda-mail.ts`, `ronda.ts`)

`rondaChanges` (`packages/engine/src/ronda-changes.ts`) now reads five additional zero-LLM deterministic sensors before any model or judge is called:

- **Quadros (`kanban_cards`)**: new cards, moved/updated cards, cards due within 48h (`dueSoon`), overdue cards, and stale cards (`stale`, reading `stage_entered_at` and list `stale_after_hours` defensively with a 48h default).
- **WhatsApp (`whatsapp_chats`)**: chats where `needs_person = true` and unanswered inbound chats (`!lastFromMe` waiting past the threshold).
- **Agenda (`calendar_events`, `calendar_proposals`, and Google Calendar when connected)**: events starting in the next 24h (for pre-meeting preparation) and pending calendar proposals.
- **Portal (`portal_posts`)**: posts where a client requested adjustments (`adjust_requested` / `adjusting`, with latest client note) and recently approved posts (`approved`).
- **Tarefas (`issues`)**: 24–48h look-ahead before due date (`dueSoon`) and tasks assigned to humans that are blocked or stalled without progress (`blockedOrHumanStalled`).
- **Shared team mailboxes (`ronda-mail.ts`)**: `rondaMail` now includes shared team mailboxes (`createdByUserId IS NULL`) and the person's own mailboxes. The watch list can narrow that set.
- **Resilient window**: `windowStart` ignores `status = 'failed'` runs, and critical state sensors (overdue, dueSoon, stale, unanswered, needs_person, adjust_requested) use `lastCompletedAt` (`status IN ('reported', 'silent')`) bounded to 7 days so a `ronda_quiet` skip never hides an unresolved item.

### 2. Fifteen New Workspace `ROUTINE_EVENTS` (`routines.ts`, `kanban-events.ts`, `proactive-events.ts`)

`ROUTINE_EVENTS` is expanded with 15 internal workspace events:

- **Quadros**: `kanban.card_created`, `kanban.card_moved`, `kanban.card_updated`, `kanban.card_stale`, `kanban.card_due_soon` (hooks isolated in `packages/engine/src/kanban-events.ts`).
- **WhatsApp**: `whatsapp.message_received`, `whatsapp.needs_person`, `whatsapp.chat_unanswered`.
- **Tarefas**: `issue.status_changed`, `issue.assigned`, `issue.overdue`.
- **Agenda**: `calendar.event_starting_soon`, `calendar.event_ended`.
- **Portal**: `portal.adjust_requested`, `portal.post_approved`.

Immediate events fire through `fireRoutineEvent` when the action occurs (`kanban.ts`, `issues.ts`, `whatsapp/inbound.ts`, `whatsapp/agent.ts`, `approval-portal-clients.ts`, `approval-portal-tasks.ts`). Time-windowed events (`calendar.event_starting_soon`, `calendar.event_ended`, `issue.overdue`, `kanban.card_due_soon`, `kanban.card_stale`, `whatsapp.chat_unanswered`) are swept every 5 minutes by `sweepProactiveRoutineEvents` (`packages/engine/src/proactive-events.ts`) in `apps/server/src/workers.ts` with deterministic window-based `dedupeKey`s.

### 3. Proactivity Levels & Watched Sources for All Specialists (`agents.proactivity`, `routines.proactivity`)

Two JSONB columns are added via `EXTRA_COLUMNS` in `packages/db/src/client.ts`:

- `agents.proactivity` (`jsonb not null default '{}'::jsonb`)
- `routines.proactivity` (`jsonb`)

Each agent's ronda supports:

- **`level`**: `"off" | "conservative" | "active" | "autonomous"`, mapping to worth-judgment thresholds `0.65` (`conservative`), `0.45` (`active`, default), and `0.30` (`autonomous`).
- **`sources`**: `{ sectors?, boards?, channels?, whatsappAccounts?, mailAccounts? }` to scope what the specialist watches.
- **Specialist Ronda Context (`specialistRondaBrief`)**: non-right-hand specialists receive a tailored proactive context header in `buildRunContext` (`packages/engine/src/context.ts`) with their watched sectors, proactivity posture, and instructions to propose concrete actions via `hand_off`.
- **1-Click Doug Team Proactivity (`activateProactive`)**: `useDougTeam` and `activateDougTeamProactivity` in `packages/engine/src/doug-team/create.ts` can enable daily proactive rondas with sector-appropriate watched sources across the specialist team in one click.

### 4. Structured & Safe 1-Click Action Proposals in `hand_off` (`hand-off.ts`, `sector-cards/cards.ts`)

`hand_off` accepts an optional `proposals` array (up to 4 items) of kinds:

- `calendar_event`: creates a 1-click block card (`propose_calendar_event`) that schedules the event under the person's authority when they click **Aprovar evento**.
- `draft_message`: creates a 1-click block card (`propose_draft_message`) showing the drafted WhatsApp or email reply. It **never** sends externally on its own; clicking **Aprovar envio** posts the person's explicit approval in the conversation (`replyToBlock`), waking the agent under the person's authority so the send passes through `ToolGateway`, `approvals_level`, and `audit_log`.
- `move_kanban_card`: creates a 1-click block card (`propose_move_kanban_card`) that moves the card via `updateCard` as the clicking user.
- `create_task`: creates a 1-click block card (`propose_create_task`) that creates the task via `createIssue` as the clicking user.

Every proposal card also includes an **Agora não** (`dismiss_proposal`) button and works automatically with mobile lock-screen push actions (`notificationButtonsOf` in `push-actions.ts`).

### 5. Instinct Mode Refinements (`instinct.ts`, `instinct-check-in.ts`, `autonomy-report.ts`)

- `asksGatedAction` no longer false-positives when an agent asks leave only to **draft or prepare** an email or post (`DRAFT_ONLY_ASK` without `HARD_GATED_ASK`), while keeping the gate on any question about sending, publishing, paying, or deleting.
- `sweepInstinctCheckIns` now follows up on open proposal cards (unacted `block_actions` or `meta.proactiveProposals`) and explicit awaiting-confirmation commitments in addition to questions ending with `?`, with a configurable `maxPerDay` cap (default 2/day/person) and daily tracking via `instinctCheckInRows` in `autonomy-report.ts`.

## Addendum (2026-12-15): Project Manager Ronda, File Delivery, Open Loops & Friction Sensor

To move Doug and specialist rondas from passive executors to autonomous project managers across all connected apps and workspace operations:

1. **Routine file/attachment delivery (`hand-off.ts`)**: `hand_off` accepts `artifact_ids` (up to 10) to promote by-product files created during the same run inside the routine's private room (e.g. downloaded email attachments, exports, PDFs) into `brief.deliverTo.channelId` so they arrive directly attached on the DM message.
2. **Universal 1-click `action` proposal (`hand-off.ts`, `learned-words.ts`, `sector-cards/cards.ts`)**: `RoutineProposal` adds `kind: "action"` (`propose_action`) with `instruction` and optional `action_label`, allowing 1-click approval cards for any connected-app, Drive, routine, or organizational action (the card shows the instruction that `replyToBlock` sends to the agent, whose tools still pass through `ToolGateway`).
3. **Open commitments in the ronda judge (`ronda.ts`)**: `openCommitments` loads active org/agent/person memories (`open_question`, `decision`, `note`, `fact` with empty `channelIds`) and passes them as `open_commitments` to `worthARun`, so the judge can weigh a small change against an open commitment.
4. **Zero-LLM operational friction sensor (`ronda-changes.ts`)**: `frictionSignals` detects recurring routine failures (`>= 2` in 7 days) and Kanban board list bottlenecks (`>= 2` cards stalled past `staleHours`, scoped by `visibleBoardIdsFor` and the watch list) so rondas proactively suggest organizational and process fixes.
5. **DM-first Project Manager posture (`context.ts`, `right-hand-ronda.ts`)**: `buildRoutineContext` separates proactive rondas from silent alert-only routines (removing the "never a chat message" constraint on rondas), and `rightHandRondaBrief` / `specialistRondaBrief` instruct agents to cross-reference open loops, chase stalled work, deliver verified files, and propose concrete improvements.

## Addendum (2026-12-15) — Following work across rounds

A dependency outlives the turn that found it. Keep its next check in the existing ronda ledger so the configured schedule, pause, tool permissions and budget still govern the work. The last successful firing supplies the next snapshot, bound to the same person, agent and watched sources. A silent update through `hand_off.checks` can carry the work forward without posting to the DM or touching alerts. A match prompts verification. Closing requires the agent to record what it observed.

The morning round revisits old risks and uses the existing guaranteed-report path. Later rounds reserve space for each source and put conflicts, matching task references and blocked deadlines first. A due check can start a run on a quiet day. Urgent changes can start one directly for the right hand and autonomous specialists. The existing conservative setting keeps the judge for incoming signals. The follow-through and isolation cases live in `packages/engine/test/ronda-follow-through.test.ts`.
