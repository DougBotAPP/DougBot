# doug-0092: History recall and deterministic session handoff

Status: accepted, 2026-11-29. This instance's own. Builds on ADR 0009 (messages partitioning), 0017 (context and memory),
0032 (computer brains), 0053 (run policy and authority), 0113 (live blocks), 0151 (who sees what), doug-0056
(conversation sessions, "Nova sessão") and doug-0068 (an agent as a CLI session).

## Context

A computer brain's CLI session (Claude Code, Codex, the ACP CLIs) keeps its own conversation on disk and compacts its
context natively as it grows. Two gaps remained when a session compacts or is replaced:

1. **Recalling omitted or compacted turns inside the current conversation.** When the CLI's native compaction folds
   older turns, or when a replacement session starts from bounded excerpts, the agent needs a deterministic way to
   search and read earlier messages and captured work steps of that same conversation — without spending a model call,
   waiting on asynchronous search indexing, or widening its view beyond the conversation and its current "Nova sessão"
   boundary (`doug-0056`).
2. **Replacing a CLI session cleanly.** A session is replaced when the provider or brain changes (an edit to
   `agents.brain`, `chainStandIn`, `rightHandStandIn`), when the account or computer changes (`standInAccount`,
   `moveToNextAccount`, spill-over), when a non-`cli_session` run rotates past idle time or token budget, when a
   parallel run takes its own session (`doug-0038`), or when the session file on the computer's disk is gone. Before
   this decision:
   - Starting a new session dumped up to 30 flat messages without message IDs, head+tail preservation on large messages,
     or captured work steps, and triggered a model call (`ensureThreadSummary`) on long threads.
   - When the engine asked the runner to resume a session (`session.resume = true`, sending only the new messages since
     the last reply) whose file had been lost on disk, the runner silently fell back to starting a brand-new session
     with only the delta prompt, losing the conversation's history.

## Decision

### 1. Conversation-bound `history_search` and `history_read`

Two built-in tools under `context:read`, `history_search` and `history_read` (`packages/engine/src/history/tools.ts`),
give an agent deterministic access to the history of the calling conversation only:

- **Strict conversation and session scope** (`resolveConversationScope` in `packages/engine/src/history/queries.ts`):
  every call is bound to `ctx.orgId`, `ctx.channelId`, `ctx.threadRootId` and `ctx.runId` from the Tool Gateway. Neither
  tool accepts a channel or conversation identifier from the caller, and neither falls back to another conversation.
  Access is checked for both the agent (`channel_members` or public channel) and the person behind the run
  (`channelReaderSql`, which never grants an administrator access to someone else's DM, and covers task and live-file
  conversations). In an agents-only DM, `agentsDmReads` restricts messages and work steps to those made for the same
  reader (`readerOf`). The active `conversation_sessions` window (`sessionWindowAt`, `inSessionSql`, including
  reopened session `spans` with `skip` and `late`) is always enforced.
- **Database-anchored opaque cursors and post-read verification**: a cursor carries
  `{ v: 1, scope, channelId, threadRootId, resetSessionId, anchorMessageId, query }`, never a client-supplied ordering
  timestamp. Keyset pagination resolves the anchor row's `(created_at, id)` inside the allowed predicate so PostgreSQL
  prunes monthly `messages` partitions (`created_at <= anchor.created_at`). After assembling a page, a post-read check
  confirms the active `conversation_sessions` boundary and every returned message's existence and revision so concurrent
  resets, deletes or edits fail closed.
- **`history_search`**: requires `query` (1–200 chars; multi-term case-insensitive lexical match with quoted-phrase
  support), optional `after` (`24h`, `7d`, `YYYY-MM-DD` or ISO timestamp), `cursor`, and `limit` (default 5, max 10).
  Scans up to 200 messages per pagenewest-first, returns centered excerpts (`≤ 400` chars), and caps the serialized JSON
  response at `≤ 8,000` characters. It makes zero model or embedding calls.
- **`history_read`**: reads the latest messages of the conversation, a single message by `messageId` (with `offset` and
  `nextOffset` for large messages), or older messages before `before` (an opaque cursor or a `messageId` from the same
  conversation), with `limit` (default 10, max 20) and a serialized JSON cap of `≤ 16,000` characters. For a message
  carrying a live block (`kind = 'block'`), list reads include a `page` hint and single-message reads extract the block's
  visible text via `visualPageText` (or `blockSpecText` / `blockShows` for spec blocks). With `includeWorkSteps: true`,
  it formats the linked run's `agent_run_steps` (`tool_call`, `tool_result`, `error`, up to 40 steps, redacted, without
  raw reasoning or full tool results, omitting `outside` payloads) in slices of up to `4,000` characters with
  `workStepsOffset` and `nextWorkStepsOffset`.
- **Deferred discovery and run policy**: both tools are registered in `UNLISTED_TOOLS["context:read"]`, `RARE_TOOLS`
  (behind `find_tools`/`use_tool` on the default path, and out of `DIRECT_TOOLS` so they sit behind
  `tool_search`/`tool_describe`/`tool_call` in `cli_session`), `READS` in `run-policy.ts` (`{ kind: "read" }`, allowed
  for `person`, `unattended`, `routine`, `fedByRoutine` and `widget` runs within their own room), and `QUIET_TOOLS`.

### 2. Deterministic replacement-session handoff (`≤ 32,000` characters)

Whenever a computer brain starts a non-resumed session (`!session.resume`) in a conversation that already has history in
its current session window, `buildReplacementHandoff` (`packages/engine/src/history/handoff.ts`) builds a deterministic
handoff packet with zero model calls:

- **Character budget**: `32,000` characters total (`24,000` for recent messages, `4,000` for older 600-character
  excerpts, `2,000` for captured work steps from `agent_run_steps`, `2,000` for the header and instructions; `8,000`
  characters for routine sessions). Any spare budget from work steps and the header goes to expanding the latest user
  and assistant messages.
- **Head and tail preservation**: `historyExcerpt` keeps both the beginning and the end of long messages with
  `\n[... omitted; use history_read with this messageId ...]\n` without splitting UTF-16 surrogate pairs, and labels
  every message with `[messageId: <id>]`.
- **Bounded pagination and no old provider process**: pagination reads 20 messages at a time newest-first and stops as
  soon as the `28,000`-character message budget is filled. Work steps are read in batch from `agent_run_steps` in
  PostgreSQL, never by spawning an old CLI process. When a "Nova sessão" boundary exists with earlier messages before it,
  the handoff includes a note not to bring up prior sessions unless asked.
- **First-turn retry safety and tracking**: `agent_cli_sessions.replaced_from` records the previous `session_id` when a
  binding rotates. If the first turn of a bound CLI session fails before completing (`binding.turns === 0`),
  `cliSessionTurn.failed()` clears `delivered` back to `null` so the retry still delivers the replacement handoff.
  Replacement computer sessions with a deterministic handoff skip the blocking `ensureThreadSummary` model call and
  record a metadata-only `context` step (`sessionHandoff: { reason, chars, recentCount, olderCount, stepsCount, hasOlder }`).

### 3. Runner protocol (`requireResume` and `session_not_found`)

From runner protocol `HANDOFF_PROTOCOL` (75) on, `BrainTurnRequest` carries `requireResume: true` whenever the engine
expects an existing CLI session on disk (`session.resume === true`). If the runner cannot find the session on disk
(Claude Code session file missing or rejected on `--resume`, Codex `thread/resume` failing, or ACP `session/load`
failing), the runner returns `{ type: "error", code: "session_not_found", retryable: true }` instead of silently
starting an empty session with a delta prompt. The executor catches `session_not_found` before any tool has executed,
allocates a fresh `brainSessionId`, updates the run and `agent_cli_sessions` binding, builds the `32,000`-character
replacement handoff, and retries the turn cleanly. Runners on older protocols keep working as before.

### 4. Bounded paging in `read_conversation`

`read_conversation` (`packages/engine/src/context/tools.ts`) now respects the active `conversation_sessions` window when
reading the calling conversation and applies head+tail truncation with `messageId` and `offset` hints pointing to
`history_read` when a message is cut short.

## Consequences

- Two partial indexes on `messages` (`messages_org_channel_id_idx` and `messages_org_channel_created_id_idx` where
  `deleted_at IS NULL`, built via `EXTRA_COLUMNS` without `CONCURRENTLY` because `messages` is partitioned) keep anchor
  lookups and reverse keyset scans fast per partition.
- Native mid-session compaction remains owned by each CLI provider (Claude Code, Codex, ACP) and by `fitContextWindow`
  on `ModelBrain`; replacement handoffs and `history_*` calls add zero model calls.
- Older runners (`< 75`) ignore `requireResume` and remain compatible while upgrading.

## Addendum 2026-12-18: a compacted hand-off, said in the conversation

Like T3 Code handing a thread to another model, a replacement session now starts from the conversation compacted, and
the person sees the hand-off:

- When the excerpts leave older messages out, the handoff leads with the summaries written when the tab's earlier
  stretches closed (`tabCompacted`, `COMPACTED_HEADER`, at most `COMPACTED_CHARACTERS`), oldest first, inside the same
  32,000 characters. No model call; the summaries are read as outside text. "Work in progress" reads only the tab's
  runs (`runInSessionSql`).
- The reply of a run whose AI is another than the conversation's last run's (a person's `/model`, the agent's AI
  changed, a computer brain for another) carries `meta.handoff` `{ from, to }`, named by the server (`brainSwitchOf`:
  a computer brain's name, an API model's label), looked at once a run. The apps draw one line under that reply,
  "Claude Code passou a conversa para Codex" (`handoffOf`, web `HandoffLine` in `ChatNotices.tsx`, phone in
  `StoppedLine.tsx`), hidden in simple mode like the other notes on which model answered (doug-0046).

## Addendum 2026-12-24: a long message read on where it was found

§4's hint pointed to `history_read`, which reads only the calling conversation: a long message found in another one could not be read to its end. `read_conversation` now goes on by itself, with `message` and `offset` ([0138](0138-message-links.md), addendum of the same day), and `history_read` says so for an id of another conversation.
