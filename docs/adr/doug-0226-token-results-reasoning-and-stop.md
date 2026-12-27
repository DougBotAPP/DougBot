# doug-0226: Lower default effort on economic models, skip uncalibrated judges, show live reasoning, and keep Stop visible

Status: accepted, 2026-12-23 (updated 2026-12-25). This instance's own. Amends
[doug-0046](doug-0046-conversation-without-technique.md) (live work line) and token-trim (ADR 0043).

## Context

Everyday latency and UX gaps in runs: economic-tier API models defaulted to provider-chosen high effort;
uncalibrated judges were called for `tool_groups` only to time out, and `follow_through` retried after a timeout;
`search_context` returned empty when no single message matched every word; the live work line only opened its details
when it had reasoning text or a step, so an opaque model looked stuck; and the composer's Stop was the Send button
morphing only while the box was empty, so a draft, a recording or an open DM pane hid it.

## Decision

1. **Tool-result trimming stays with ADR 0043's `cutOldToolSteps`.** An earlier draft cut results above 8,000
   characters on entry (`cutToolResultsForModel`) and halved `read_conversation`'s page size to 7,600 characters,
   which forced extra `expand` and pagination round-trips and bypassed ADR 0043's `WORTH_CUTTING` threshold and
   600-character old-step collapse. Tool results stay whole on first read and shrink only when `cutOldToolSteps` pays
   for re-reading the tail; `read_conversation` keeps its 15,500-character page size with a stable `before` cursor.
2. **The economic tier thinks low by default when no effort was chosen.** A fixed API model in the catalog's small or
   cheap tier sends `low` instead of leaving the provider free to think high; an explicit effort and "Automático"
   still win. Summary and reflection keep using the organization's cheapest available model, which for a Command
   Code workspace is the provider's cheap model (`deepseek-v4.1-flash`).
3. **Short direct answers and uncalibrated judges skip `tool_groups`; timed-out `follow_through` is not retried.**
   Direct answers keep core tools and attachments without spending a `tool_groups` call, workspaces without a
   calibrated Jev skip `tool_groups` immediately, and `continuationVerdict` does not retry a timed-out review.
4. **The live line is always expandable while a run is active.** Calm mode's disclosure and activity mode's line
   and card open a panel with elapsed time and streamed reasoning as plain text; with no reasoning text (opaque
   reasoning) the panel still opens with elapsed time, the last step or plan and a clear notice. The panel scrolls
   inside a fixed height on the chat bubble's own opaque surface (`--db-palco-3`, falling back to `--vd-base`), with
   muted `--muted` text, 12 px radius and a subtle ring rather than a loud floating box. `min(560px, calc(100vw - 48px))`
   wide in activity and `min(560px, calc(100vw - 48px - var(--name-face) - 8px))` in calm, where the line is indented
   and so on a 390 px phone its 302 px panel starts at x=53 and ends at 355, inside the screen (never the inline
   phrase's width). It sits above the line in normal flow (`order: -1`, `position: static`), so opening it makes the
   composer area grow and never covers a message, bubble or card; it is never stored and disappears when the run ends
   or stops.
5. **Stop is a dedicated control, always visible while the run is active.** The composer keeps a 44 × 44 circular
   icon Stop beside Send whatever the draft, recording, attached audio or open side pane; it uses the composer's
   gray glass pill surface with the design system's red stop square inside, and the same shape stays while stopping
   (showing "Parando…" / "Stopping…" as its accessible label, disabled with `data-stopping`, quiet square). It calls
   `cancelRun`, which aborts the model stream and tools and tells the runner to cancel; Esc remains a non-stop key.

## Consequences

- `cutOldToolSteps` (ADR 0043 addendum 2026-12-23) remains the single mechanism shrinking old tool results without
  hurting prompt-cache stability or causing unnecessary `expand` / `read_conversation` round-trips.
- Workspaces without Jev avoid waiting on an uncalibrated `tool_groups` call, and `search_context` falls back to
  any-word matching with an explicit notice only when all-word search returns nothing.
- The reasoning panel is presentation-only: the server already never persists `agent.reasoning`.
- `ComposerWorking.stopInPane` is accepted for compatibility but the composer's Stop is no longer hidden by it.
