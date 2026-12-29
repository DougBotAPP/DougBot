# doug-0096: Single background memory and skill reviewer

Status: Accepted, 2026-11-29.
Supersedes: 0120 (background learning, promotion, decay, and learned-line notifications when enabled).
Amends: 0017, 0020, 0028, 0167, doug-0068.
Respects: 0137 (right-hand DM isolation), doug-0013 (agent twins), doug-0035 (separate operation), doug-0063 (house skills).

## Context

Previously, several independent background jobs wrote to an agent's memory and skills: `context.learn` after every turn, `context.reflect` on thread idle, daily consolidation (`consolidateOrg`), session compaction (`consolidateItem`), how-to promotion (`promoteHowTos`), skill decay (`decayAgentSkills`), and `CLI_REVIEW_JOB`. Each writer saw only a partial window, could duplicate or contradict another writer, and appended unstructured bullets under a `## Learned` section in `agents.instructions`. Meanwhile, `retrieveForRun` held back an agent's own memories on 1 out of 10 runs (`HOLDOUT_EVERY`), and shared skills updated `skills.body` in place across all agents.

## Decision

### 1. One background reviewer per eligible conversation

When a workspace sets `organization_settings.memory_review_interval > 0` (`10`, `20`, or `40`; `0` = Off by default for existing workspaces), all legacy background memory/skill writers stop mutating memories or skills, and one job (`memory.review`) owns background memory and skill updates.

- **Eligible conversations**: 1:1 human-to-agent DMs (main conversation and side threads). Public/private team channels, multi-agent channels, routines (`background = true`), failed/canceled runs, and agent-to-agent DMs are excluded.
- **Four triggers** (tracked per `(org_id, agent_id, channel_id, thread_id)` in `memory_review_state`):
  1. Turn counter reaches `memory_review_interval` (`10`, `20`, or `40`) — runs that already called `remember`/`forget` reset the counter.
  2. Conversation idle for 15 minutes with at least 3 unreviewed turns (`enqueueIdleMemoryReviews`).
  3. Chat cleared ("Nova sessão", `openSession`) with at least 1 unreviewed turn.
  4. Side thread closed (`setThreadState`) with at least 1 unreviewed turn.
- **Serialization**: At most one review runs per agent at a time (`pg_advisory_xact_lock` + `running_since` with a 5-minute stale-lock recovery); concurrent triggers mark `pending = true` and drain FIFO when the active review finishes.
- **Non-intrusive silent notices**: Review and skill notices carry `meta.memoryReview = true` (treated as silent: no unread badge, no push, no mention routing). If the agent has an active turn running in the conversation, notices are stored in `memory_review_state.held_notices` and flushed when that turn completes.

### 2. Model Gateway, cheaper-model selection, and redaction

- Every reviewer and skill-writer call runs tool-less through `ModelGateway.completeForAgent`, checking agent budget (`assertCanWork`), reserving and settling against `agent_budget_periods`, and logging `usage_records` with `org_id`, `agent_id`, `kind = "summary"`, and `cost_nano_usd`.
- `resolveReviewModel` switches to the provider's cheaper model (`cheapModelOf`) **only** when it is cataloged, the credential is valid, and `candidate.prices.input < own.prices.input` (both strictly positive and priced). Custom/unpriced endpoints keep the agent's own model. Computer brains fall back to the workspace summary model or house AI when no direct API key exists, or skip silently when no credential is available.
- All transcripts, memories, work steps, and skill bodies are redacted (`redactCredentials` + `scrubSignIns`) before entering any prompt.

### 3. Essential vs. searchable memory and structured instructions

- `context_items.inclusion` (`essential` | `searchable`) separates always-loaded memories from search-recalled memories. When the reviewer is active, `retrieveForRun` disables `HOLDOUT_EVERY` and injects all `essential` memories whole up to an 8,000-character budget (with `cli-session/lean.ts` prioritizing `inclusion = 'essential'` too).
- Facts go to memory (`context_items`), standing behavioral rules go to `agents.instructions`, and reusable multi-step workflows go to skills.
- Instruction proposals (`withStructuredRule` in `context/proposals.ts`) insert rules in place under matching or topical headings and never create or append to a `## Learned` section.

### 4. Atomic apply and non-negotiable safeguards

- `applyMemoryReview` applies `forget -> update -> add` in a single database transaction and enforces:
  - **Epoch abort**: if `agents.memory_review_epoch` changed since the review started (e.g., chat clear or human deletion), the review commits nothing.
  - **Human sovereignty**: items with `created_by_kind = 'person'`, `user_controlled = true` (set whenever a person writes, edits, pins, confirms, or changes `inclusion`), or `kind = 'rule'` are never updated or forgotten by the reviewer.
  - **Concurrency and fidelity**: items modified since read (`updated_at > read_at`), items not in the reviewer's snapshot, and items whose text changed under redaction are never modified.
  - **Caps**: 200 active items per agent and 8,000 characters of `essential` memory.
  - **Isolation & twins**: Right Hand DMs keep `scope_type = 'person'`, `scope_id = dmPersonId`, `channel_ids = [channelId]`, `reach = 'here'`. Local `fact`/`decision` items get `reach = 'here'`; craft (`preference`/`lesson`) keeps `reach = null` so twins (doug-0013) and separate operation (doug-0035) keep working. `separate-operation.ts` also extracts named clients/projects from local `fact` items so the fence holds when `reflectThread` is off.

### 5. Skill learning and immutable revisions

- Workspace setting `organization_settings.skill_learning_mode` supports `automatic`, `ask`, and `off`.
- Reviewer detects reusable procedural lessons using strict signal rules (`correction`, `repeated_fix`, `multi_step_recovery`, `user_requested`).
  - `automatic`: runs a separate tool-less skill writer (`skillWriterPrompt`), verifies `writerCanRevise` (<= 10,000 chars) and `revisionKeepsSkill` (rejects >25% + >200 chars cut or non-ASCII letter loss), and saves an immutable revision. If automatic writing fails or is guarded, falls back to an `ask` card.
  - `ask`: posts a silent `meta.skillSuggestion` card with `Save` / `Update` and `Dismiss`. Saving calls `POST .../skill-suggestions/{messageId}/save` idempotently using the same tool-less skill writer (no full agent turn). If the user ignores the card and continues in chat, the next turn receives a one-shot `pendingSuggestionNote`.
  - `off`: skips skill creation/revision.
- **House skill & multi-agent isolation**: `skills.house_skill !== null` (doug-0063) is strictly forbidden from agent/reviewer edits. All revisions append immutable rows in `skill_revisions` and bind `agent_skills.installed_revision` per agent so one agent's revision never overwrites another agent's view of a shared skill. In-turn `save_how_to` is omitted when the reviewer is active, and proactive in-turn `update_skill` is gated to `automatic` mode on unlocked, non-house skills unless explicitly requested by a person.

### 6. Safe rollout and reversible one-time cleanup

- Existing workspaces keep `memory_review_interval = 0` (Off) until an owner or administrator enables it in Settings (`GET`/`PUT .../organizations/{orgId}/memory-review`).
- Legacy memories and `## Learned` blocks are migrated only via a two-phase owner/admin cleanup (`packages/engine/src/context/memory-cleanup.ts`):
  - **Phase 1 (`POST .../memory-cleanup/propose`)**: read-only on `context_items` and `agents`. Produces a `proposed` plan (`archive`, `merge`, `promoteToSkill`, `rewriteInstructions`) in `memory_cleanup_proposals`, strictly excluding `person`, `user_controlled`, and `rule` items.
  - **Phase 2 (`POST .../memory-cleanup/{proposalId}/apply`)**: runs only on explicit owner/admin action in one transaction, saving a full `snapshot` (`items`, `createdItemIds`, `previousInstructions`) and bumping `memory_review_epoch`.
  - **Reversion (`POST .../memory-cleanup/{proposalId}/revert`)**: restores every item and `agents.instructions` byte-for-byte from `snapshot`.

## Consequences

- Memory and skill evolution becomes predictable, budgeted, auditable, and strictly non-destructive toward human-written rules and house skills.
- `memory_review_state`, `skill_revisions`, and `memory_cleanup_proposals` are registered in `workspace-reset.ts` so workspace resets erase all org data cleanly.
- Out of scope for v1: automatic team-channel review, automatic cross-agent skill sharing without owner action, and automatic application of legacy cleanup proposals.

## Addendum 2026-12-29: a person's edit reaches every agent

A person who edited a skill in the app saw the new version saved, while an agent that had learned a revision of its own
(`agent_skills.installed_revision`) kept reading that one. Saving a skill by hand (`updateSkill`) now takes every agent
off its revision, in the same transaction, as an accepted proposal already did for its agent: what the editor shows is
what agents read. The revisions stay in `skill_revisions`, and an agent may learn a new one from the new text. An update
from the skill's link or the Marketplace changes nobody's revision.
