# 0050. A stable prompt prefix per conversation: frozen sections, updates as messages, an anchored history

- Status: Accepted in part (see "What is in place"); frozen sections and `prompt_snapshots` were not built
- Date: 2026-10-21
- Revises: prompt assembly in `buildRunContext` (`packages/engine/src/context.ts`) and the extras added in `executor.ts`
- Related: ADR 0043 (tools and context on demand), ADR 0051 (compaction)

## Context

Within one run, caching works: system blocks marked `cache` get a breakpoint and top-level automatic caching covers the growing tool loop (`packages/providers/src/anthropic.ts`). Across runs of the same agent in the same conversation, almost nothing is reused:

- **History is a sliding window** of the last `AGENT_CONTEXT_MESSAGES` (30). Every new message shifts the start, so the conversation prefix differs on every run.
- **Per-run blocks sit in the middle:** "# Where you are", "# Your team", capabilities and skills are rebuilt each run; "# What you know (memory)", "# Organization wiki" and "# Earlier in this thread (summary)" are pushed by the executor after "# Now", which changes every run.
- Measured: cache reads were 0 on one agent's runs.
- Claude Code and Codex sessions are resumed with their original system prompt, so memory, "Where you are" and "Now" go stale.

## Decision

### Frozen sections per agent and thread

- New table `prompt_snapshots`: `(org_id, agent_id, thread_root_id)` → `epoch`, and per section `{ text, sha256 }`. Sections: `org`, `instructions`, `how_you_work`, `capabilities`, `skills`, `team`, `where`, `memory`, `wiki`, `summary`.
- The first run in a thread renders every section and stores the snapshot. Later runs of the same agent there send the stored text byte for byte, in a fixed order, stable blocks first.
- The snapshot is rebuilt only when the thread's epoch changes (compaction, ADR 0051), when the agent's instructions or brain change, or when it is older than 24 h.

### Changes travel as an update message

- Each run re-renders the sections and compares hashes with the snapshot.
- A changed section produces an `# Update` block appended at the end of the conversation, before the trigger message: "Memory, new since earlier: …", "Team: @iris joined.", "Where you are: this thread is now in #ops." Only the difference: new or removed lines, at most 2,000 chars, else "Memory changed: use search_context".
- The snapshot isn't rewritten until the next epoch, so the next run sends the same prefix and the same update (marked "Already told: …" so the model doesn't react twice).
- **Claude Code / Codex:** the same update block is prepended to the prompt of a resumed session. This fixes the stale system prompt of a resumed session without restarting it.

### Anchored history

- The history starts at the thread's anchor: the last message covered by the thread summary (ADR 0051), or the thread's first message. It no longer slides by one on every message.
- When the history from the anchor passes 60 messages (or the token budget), compaction moves the anchor and bumps the epoch.

### "Now" really last

Order: frozen sections (cache breakpoint after `where`) → history from the anchor (automatic caching) → `# Update` → `# Now` → the trigger message.

### Measure

- `model_call` step: `cache_read_tokens / input_tokens`, the epoch, and the sections whose hash changed (`prefix_changed`).
- Target: above 70% cache reads on the second and later runs of an active conversation.

## Consequences

- Cheaper and faster replies in long conversations, with every provider that caches prefixes.
- An agent may see memory "as of" its last compaction plus updates, never silently stale: every change is either in the frozen section or in an update.
- New migration for `prompt_snapshots`. The snapshot is cache, not truth: deleting it only costs one cold run.

## What is in place (2026-12-18)

- **Measure**: every API model call hashes its prefix in the order the provider reads it (`packages/engine/src/prompt-prefix.ts`: model, tools, cached system, rest of the system, first message). The `model_call` step keeps the hashes and, against the agent's call before it in the same conversation, what changed and where the prefix broke (`prefix.broke`).
- **Anchored history** without the summary: a cut history starts at a message picked by its id, so the start moves every few messages, not on each one (`historyStart` in `context.ts`).
- **What changes per turn is read after the request** (`turnNotes`), not in the system.
- **Skills the request matched** (built-in knowledge, a `$skill`) are read after it too; only the agent's own skills stay in the cached system (`ContextBlock.apiSplit`).
- **One model while its cache is warm**: under "Automático" a thread keeps its model while that model's cache still holds the conversation, unless the difference is clear: two tiers apart, or one tier up the judge is sure of (`stickyChoice` in `auto-model.ts`). A short direct answer keeps its own fast lane: its prompt is another one, it waits for nothing, and neither it nor a greeting becomes the thread's model.
- **How long Claude's API keeps the prompt** (`PROMPT_CACHE_TTL`, `promptCacheTtl`): an hour in conversations, 5 minutes in background runs, whose calls follow one another.
- **Laid out for each provider** (`packages/providers/src`): breakpoints after the system's cached blocks and after the history, on Claude, on GPT-5.6 and later (whose system goes in a first `developer` message, since `instructions` are never cached there) and on the OpenRouter models that cache only where told; the conversation's id for OpenAI's earlier models and OpenRouter's routing; a call on its own doesn't pay to write what nothing reads again. `allowed_tools` isn't sent: a run's tool list only grows, the stable tools first.
- **Not built**: `prompt_snapshots`, epochs and the `# Update` message. The measurement above says whether they are worth their table.
