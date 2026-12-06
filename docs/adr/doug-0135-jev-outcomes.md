# doug-0135: Whether Jev was right

Status: accepted (2026-12-04). This instance's own; builds on ADR 0013 (routing decisions stored), ADR 0028 (the judge) and ADR 0073 (Jev's key).

Code: `packages/engine/src/jev-outcomes.ts` (`withJudgmentLog`, `labelRoutingOutcomes`, `purgeJudgments`, `jevReport`, `jevTable`), `packages/db/src/schema/jev.ts` (`jev_judgments`), the columns `routing_decisions.outcome`/`outcome_at` and the table in `EXTRA_COLUMNS` (`packages/db/src/client.ts`), wired in `apps/server/src/engine.ts` and on the workers' `jevOutcomes` tick, read by `bun run report:jev` (`apps/server/scripts/jev-report.ts`).

## Context

Jev answers about twenty kinds of judgments: who answers a message nobody @mentioned, whether a mention wakes an agent, memory, how a turn ends, the catch-up, which tool groups load, the context budget, the ronda, a command's risk, a connector tool's level, a permission change, media, status, screens. Callers act on its probabilities at fixed thresholds, each tuned once against an offline eval.

Nothing told whether those decisions held in production. `routing_decisions` kept each routing decision, and nothing ever looked at what came after it. Other judgments left only a usage row, recorded as `router` whatever the kind, so neither how often each kind fell back to the small model or failed, nor how often Jev was unsure, could be read. Thresholds and prompts were changed blind, and a server running without Jev's key lost a dozen calibrated judgments without anyone seeing it.

## Decision

1. **Every judgment is kept as numbers** (`jev_judgments`): its kind, the judge asked (`jev` or `llm`), how long it took, why it failed as a word of `JUDGMENT_ERRORS` (`off`, `capped`, `calibrated`, `vision`, `no_model`, `timeout`, `refused`, `limited`, `down`, `bad_answer`, `failed`) and each answer as its type, probability, listed option or level. Never the message, the state or the question: what decided is kept, not what was read. Jev and the fallback are each wrapped by `withJudgmentLog`, so a fallback's answer and the failure that led to it are two rows. The write never holds or fails a judgment. Rows are kept 30 days.
2. **Each routing decision gets an outcome** once its window (`OUTCOME_WINDOW_MS`, 10 minutes) passed, from the same person's next message in the same place and the picked agents' runs: `kept`, `redirected` (that next message @mentioned an agent that wasn't picked), `declined` (every picked agent's run ended done without a message), `quiet` (nobody picked and the next message called no agent), `missed` (nobody picked and it called one), `other` (not a person's message). A pick whose run still goes waits; a decision older than two days is never labeled. `redirected`, `declined` and `missed` are the wrong ones.
3. **One report reads both** (`jevReport`, `bun run report:jev [--days N] [--org id]`): per judgment kind its volume, answers by judge, failures by word, the share it was unsure about (a yes/no between 0.35 and 0.65, a top option under 0.6) and its latency; per routing strategy its outcomes and wrong rate.
4. **Thresholds stay code.** The report tells which to look at; changing one still goes through its eval and a commit.
5. **A reset erases the judgments** (`RESET_ERASES`); routing decisions already were.

## Consequences

- The outcome signals are proxies. A person may @mention another agent for something new, and an agent may rightly pass. The wrong rate is a trend to compare across releases and strategies, not a score of any one decision.
- Judgment outcomes other than routing are not labeled yet: their volume, fallbacks, failures and uncertainty are. Labeling them (a woken agent that passes, a memory a person undoes, a turn the person had to push on) is the next step, as is recalibrating thresholds from the labeled rows.
- One more insert per judgment, outside its wait. Volume is bounded by 30 days of retention, swept on the same tick.

## Alternatives considered

- **Keeping the state and questions too**, to replay judgments against a new model. Message text would then live in a second place with its own retention and access; the evals keep curated cases for replay instead.
- **Labeling with a model** ("was this the right agent?"). It would be the judge grading itself; what people did next is outside evidence.

## Addendum 2026-12-04: truths and tuned bars

Code: `packages/engine/src/jev-tuning.ts` (`noteJudgmentEvidence`, `labelJudgmentTruths`, `suggestBar`, `nextBar`, `tuneThresholds`, `refreshTunedBars`, `tunedBar`, `tuningTable`), `jev_judgments.subject_id`/`truth`/`truth_at`/`evidence` and the table `jev_thresholds` in `EXTRA_COLUMNS`, read by `chooseToolGroups` (`tool-loading.ts`) and the mention wake in `jobs.ts`, the evidence written from `run-tools.ts`.

1. **A judgment says what each question is about.** `JudgeRequest.subject` (the message decided on) and `keys` (per question: an agent id, a tool group's key) are kept with it and never sent to the judge.
2. **The truth of each yes/no question is written once it can't change** (`truth`, per question id):
   - `tool_groups` ("will it need this group?"): after the run ended, whether it called a tool of that group (`evidence`, noted from `run-tools.ts` on every call, loaded or through `use_tool`).
   - `mention_needs_nothing` ("does this mention leave the agent nothing to do?"): after `OUTCOME_WINDOW_MS`, a woken agent that ended without a message had nothing to do; one that wasn't woken had nothing to do unless someone @mentioned it again in that place within the window.
3. **Bars are tuned from the truths, slowly.** Each kind in `TUNABLE` has the code's bar and two costs (reading the condition true when it wasn't, and false when it was) that give that bar back for a judge whose probabilities are right. Once a week the labeled pairs of the last 30 days give the bar with the least cost (0.05 grid, ties toward the code's), with at least 100 labels and 10 of each truth; the bar moves toward it by 0.05 at most and never beyond 0.15 of the code's. A change of the code's bar starts over from it.
4. **Callers read `tunedBar(kind, codeBar)`**, synchronous, from what each replica read on the workers' tick. The safety judgments (`permission_change`, `mission_command_risk`, `connector_tool_level`) are not in `TUNABLE` and never will be: a person changes those in code.
5. **`bun run report:jev`** also prints each tuned kind: its bar, the code's, the suggestion, the labels and how often each bar reads wrong.

The truths are observational: a group loaded up front gets used more readily than one the agent has to search for, and a woken agent may answer when it needn't. The band and the step keep such bias from moving a bar far; the report shows the error at both bars so a person can tell.
