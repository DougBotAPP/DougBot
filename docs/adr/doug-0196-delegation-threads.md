# doug-0196: Isolated delegation threads and safe parallel execution

Status: accepted. This instance's own. 2026-12-15. Builds on ADR 0034 (consultations), ADR 0053 §9 (agents' DM
isolation), ADR 0095 (agent hand-offs), docs/adr/doug-0056-conversation-sessions.md (conversation sessions),
docs/adr/doug-0068-agent-as-cli-session.md (CLI sessions), docs/adr/doug-0079-person-browser.md (isolated panel
threads), docs/adr/doug-0090-agent-handoff-contract.md (agent hand-off contract), and
docs/adr/doug-0093-stable-cli-session.md (stable CLI sessions).

## Context

When multiple project/context agents delegate to a shared executor agent (e.g. `@swe`, `@qa`, `@design`), pairs
already use distinct private DMs (`a:<botA>|a:<botB>`), and `laneKey` (`doug-0090`) already stops unrelated runs from
joining in `mayJoin`. However, inside any pair's DM, messages were still posted flat (`threadId = null`):

1. **History bleed:** `forSamePerson` (`context.ts`) and `agentsDmReads` (`agents-dm-reads.ts`) isolated by reader
   authority, not by workstream, so parallel delegations from the same agent for the same person mixed in history and
   explicit reads.
2. **Session overwrite:** `agent_cli_sessions.conversation` is a UUID (`channelId` for flat DMs), so a parallel run
   starting a second CLI session overwrote the DM's single binding and broke resume on follow-up for the other stream.
3. **Flat-DM `laneKey` drift:** `${channelId}:${threadRootId}` changes on every message in a flat 1:1 DM (where
   `threadRootId = triggerMessageId`), forcing cold sessions on normal follow-ups unless the lane tracks the active
   conversation session.
4. **Dedupe, duplicate-wake, and interrupt collisions:** `sameNoteSent` deduplicated across the entire DM,
   `isHandledDuplicateWake` keyed only by `(askerRunId, targetAgentId)`, `reach.ts` omitted `laneKey`, and
   `interrupt_agent` acted across all active runs of the pair.
5. **Physical checkout safety:** Parallel write-capable CLI turns targeting the same Git checkout on a runner could
   corrupt the working tree concurrently.

## Decision

### 1. Isolated private delegation threads in the agents' DM

Every `ask_agent`, `tell_agent` (`send_message`), and `settleReach` hand-off resolves an isolated thread inside the
pair's private DM (`a:<asker>|a:<target>`):

- **Origin `laneKey`:**
  - Task/Issue run (`issueId`): `issue:${issueId}`.
  - Threaded conversation, panel session, or nested delegation (`replyThreadOf(run)` non-null):
    `${channelId}:${threadRootId}`.
  - Background routine run: `${channelId}:${threadRootId}`.
  - Flat main timeline (e.g. 1:1 person↔agent DM): `${channelId}:session:${sessionKey}` using the conversation
    session active when the origin run started (`sessionKeyAt`, `"default"` before any `"Nova sessão"`, stable across
    run resumes and compaction, reset on `"Nova sessão"`).
- **Atomic root resolution:** Under a PostgreSQL transaction advisory lock keyed by
  `(orgId, dmId, askerAgentId, reader, laneKey)`, reuse the latest non-branch delegation root for that identity, or
  insert the first message as an isolated root (`threadId = null`, `meta.delegationThread = true`,
  `meta.delegation = { laneKey, askerAgentId, reader }`) and store `delegation_root_id` on `agent_consultations`
  (additive column via `EXTRA_COLUMNS`). Legacy flat rows have `delegation_root_id IS NULL` and are never inherited.
- **Explicit parallel branches (`new_thread` / `thread_id`):** `ask_agent`, `tell_agent`, and `send_message` accept
  mutually exclusive optional parameters:
  - `new_thread: true` creates an isolated branch root (`meta.delegation.branch = true`) without replacing the default
    lane thread.
  - `thread_id: <uuid>` continues a specific delegation thread after verifying org, DM pair, delegation root marker,
    and matching reader authority.
  - Both tool outputs and `consult_reply` notices return `thread_id`.

### 2. Thread-scoped routing, history, reads, and CLI sessions

- **Isolated thread primitive (`run-scope.ts`):** Generalize `panelSession` isolation into `isIsolatedThread` /
  `isolatedThreadRootSql` covering both `meta.panelSession` and `meta.delegationThread`:
  - Root runs start with `replyInThread = true` and join no existing DM run.
  - Follow-ups arrive with `threadId = delegationRootId`, joining only active runs of that same thread.
- **History and reads:** `context.ts` excludes pre-root DM messages (`not isolatedThreadRootSql(...)`) and scopes
  recent `actionRows` in DMs to `thread_root_id` for isolated threads. `agentsDmReads` additionally restricts messages
  and runs in the agents' DM to the caller's delegation thread when invoked from one.
- **Session binding (`brains/select.ts`, `executor.ts`):** Because `replyThreadOf(run)` is `delegationRootId`,
  `conversation` is that UUID across both `cliSession` and non-`cliSession` resume paths and compaction rotations,
  with no fallback to the flat DM session.
- **Dedupe, duplicate wakes, and interruption:**
  - `sameNoteSent` scopes by `delegationRootId` (or falls back to the DM for legacy flat notes).
  - `isHandledDuplicateWake` checks per-consultation handled identity (`delegationRootId` / consultation id) so two
    independent parallel calls from the same run to the same executor never consume each other's wake.
  - `interrupt_agent` accepts optional `thread_id` and defaults to the caller's active lane delegation thread when one
    exists, protecting sibling parallel delegations between the same pair.

### 3. Concurrency and Git checkout protection

- **Single concurrency authority:** `agents.task_limit` in `dispatch.ts` (default 4) remains the single capacity gate
  per executor; `cli-session/lanes.ts` preserves per-session exclusivity.
- **Phase 1 physical checkout mutex (`apps/server/runner/repo-lock.ts`):** Write-capable `brain.turn` calls
  (`permissions.mode` not `"chat"` or `"plan"`) whose effective `cwd` lies inside a Git checkout serialize on that
  checkout's canonical root directory (supporting `AbortSignal` and `try/finally` release). Distinct repositories and
  distinct Git worktrees have distinct roots and run fully in parallel.
- **Phase 2 (future):** Automatic persistent Git worktree per `(machine, repoRoot, delegationRootId)` reused across
  follow-ups so concurrent writes to the same repository also run in parallel.

## Consequences

- Multi-project and multi-thread delegations to shared executors run in parallel with isolated memory, history, and
  resumable CLI sessions out of the box, without changing `agent_consultations` roll-up (`reportHandOffs`) or the
  read-only `ConsultationDialog` contract.
- Zero external infrastructure; one additive nullable `delegation_root_id` column and partial index in
  `EXTRA_COLUMNS`.
