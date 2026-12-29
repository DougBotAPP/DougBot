# doug-0253. Compaction beside a session, before its cache expires, and a handoff with a budget

Accepted 2026-12-29. Extends doug-0092 and doug-0093.

A long session compacts when it reaches 80% of its window, and the person waits while the provider summarizes it. A session left alone loses its prompt cache, so the next message pays for the whole context again. A session that moves to another provider starts from a replay with no record of what its commands printed.

This decision adds the rules for doing that work earlier, and the reads that make a compacted or moved conversation recoverable. There is no migration: the inputs are `brain_sessions`, run rows, the JSON of `agent_run_steps` and values a caller holds in memory.

## What runs today, and what doesn't

Live with this change:

- `read_thread_history`, a deferred read tool under `context:read`.
- `contentTail`, a field added to the stored result of a `run_code` call whose output was longer than the 4,000 characters a step keeps.

Ready and tested, but called by nothing yet:

- The background and idle decisions. No runner event reports when a prompt cache expires or that a copy is ready.
- The transcript check. It reads and answers. It doesn't fork a session, write a file or swap anything.
- `buildPortableHandoff`. Replacement sessions keep the packet of doug-0092 until both are measured on the same conversations.

Until they are connected, sessions compact exactly as before.

## Preparing a compacted copy (`brains/background-compaction.ts`)

- Preparation starts at 65% of the point where the session would compact: the provider's own point when it reports one, else 80% of the effective window. Tokens a compaction can't remove are taken from both sides.
- The copy belongs to one conversation, session, native session, account and model. A session switch, a model change, a native compaction, an interrupt, a reset or an archive drops it. A further run on the same session and model doesn't: it only adds a tail.
- The size after the swap is the copy's size plus what the session grew since the cut. If that is still over the point, the copy is dropped (`does_not_fit`).
- A bare `/compact` takes the copy (`compaction_command`). Ordinary words take it when growing as much as the last run did would reach the point (`compaction_due`). Any other native command stays on the session as it is.
- An unknown usage, window or size never starts anything. Missing is not zero.

## Compacting an idle session (`brains/idle-compaction.ts`)

- The window opens two minutes before the prompt cache expires and closes with it, for contexts of 100,000 tokens or more.
- The cache's lifetime comes from the provider's own split of what it wrote (one hour or five minutes). A call served wholly from cache renews the lifetime before it. How the session is paid decides only when the provider sends no split. An unknown expiry never compacts.
- It needs a last run that finished, on the model the next request would use. It never happens with a run queued or working, an approval or question waiting, a background task alive, the agent's automatic compaction off, a compaction brake on, or right after a compaction.

## Reading a Claude Code transcript (`apps/server/runner/claude-prepared-compaction.ts`)

The format is Claude Code's own and undocumented, so the reader refuses what it doesn't recognize, and a refusal means the normal compaction.

- It opens the file read-only, never through a link, streams it, and keeps the shape of the entries: ids, parents, calls and answers. Tool output and screenshots are dropped, except in the entries after the cut, whose lines a copy would take.
- Chain entries are `user`, `assistant`, `attachment` and `system`. An unknown kind with an id, a missing parent, a cycle, a call without an id or a broken line is `unrecognized`.
- The cut is the newest point where a model message is whole and every call has its answer. The answer to one of several parallel calls is no cut, so a run that only makes parallel calls has none until its next answer.
- Shells, monitors, agents and workflows started in the background live in the session's process, and a swap would lose them. Each stays live until the session itself was told that it ended. While any is live, both the preparation and the swap are refused.
- At the swap the file must still begin with the same bytes. A rewrite, a rewind, a compaction or an unanswered call is `changed`.

## A handoff with a budget (`history/portable-handoff.ts`)

- The packet is at most 16,000 tokens by default, estimated at four UTF-8 bytes each, and never over 64,000 bytes.
- It carries messages, commands with exit code, file changes and plans. The last request, answer, plan, command and file change go in first, then messages from the newest, then the rest of the work.
- A command keeps the last 2,000 characters of its output, because that is where a build or a test says what went wrong. Credentials are masked before the cut, so half of one can't pass as text.
- Every gap is written where it is, with what is missing and the cursor that reads it. Nothing is summarized and no model is called.

## Reading back past a compaction (`read_thread_history`)

- Pages run from the newest message, at most 30,000 bytes of JSON each, by message or by run. A message or a run too large for a page says how to read the rest.
- A provider's compaction rewrites its own transcript, never our rows, so paging crosses it. "New session" is a person's choice to leave the past behind, and paging stops there.
- Access is that of doug-0092: the workspace, the conversation, the agent's membership, the person behind the run, and one person at a time in the agents' own conversation. A reference from anywhere else gets the same answer as one that doesn't exist.
- Commands, file changes and plans are only the calling agent's own. What ran on a person's own computer is left out, and output from outside the workspace is named but not replayed.

## Limits

- Commands a CLI runs with its own shell are not stored as steps, so neither the packet nor the tool has them. Those run through `run_code` are there.
- Steps stored before this change have only the start of a long output, and say that the end was not kept.
- `contentTail` adds up to 2,000 characters to a step, for `run_code` calls over the preview only.

The compaction rules and the transcript check are modeled on T3 Code (MIT, see `NOTICE`).
