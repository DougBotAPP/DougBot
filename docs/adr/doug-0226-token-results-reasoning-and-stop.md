# doug-0226: Cut tool results once on entry, show live reasoning, and keep Stop visible

Status: accepted, 2026-12-23. This instance's own. Amends
[doug-0046](doug-0046-conversation-without-technique.md) (live work line), the prompt-cache measurement in
[doug-0050](doug-0050-stable-prompt-prefix.md), and token-trim (ADR 0043).

## Context

Three everyday costs and gaps in long runs: tool logs were truncated by the Tool Gateway and then re-trimmed again
by `cutOldToolSteps` every few steps, changing earlier messages and breaking the cached prefix; the live work line
only opened its details when it had reasoning text or a step, so an opaque model looked stuck; and the composer's
Stop was the Send button morphing only while the box was empty, so a draft, a recording or an open DM pane hid it.

## Decision

1. **Large tool results are cut once when the model reads them.** `cutToolResultsForModel` cuts a result above
   8,000 characters to its start and end with a short note naming its id and `expand`. The transcript keeps the
   full result (up to the Gateway's 50,000-character cap), `expand` reopens it whole, and `cutOldToolSteps` leaves
   these already-cut results untouched; it keeps its historical trimming for older transcripts and medium results.
   Errors, people's and agents' answers, decisions, skills and `expand` itself pass whole.
2. **The economic tier thinks low by default when no effort was chosen.** A fixed API model in the catalog's small or
   cheap tier sends `low` instead of leaving the provider free to think high; an explicit effort and "Automático"
   still win. Summary and reflection keep using the organization's cheapest available model, which for a Command
   Code workspace is the provider's cheap model (`deepseek-v4.1-flash`).
3. **Short direct answers skip the tool-group judge.** They keep core tools and attachments without spending a
   `tool_groups` call; greetings already did.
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

- Long runs with large tool outputs send about 8,000 characters per result instead of the full output, and the
  cached prefix stays identical as steps append (measured: 0 rewritten earlier messages and a cheaper real-model
  tool loop in the benchmark under `packages/engine/eval/token-bench.ts`).
- Medium results (below 8,000 characters) keep the older batch-anchor trimming, so existing behavior and tests stay
  valid.
- The reasoning panel is presentation-only: the server already never persists `agent.reasoning`.
- `ComposerWorking.stopInPane` is accepted for compatibility but the composer's Stop is no longer hidden by it.
