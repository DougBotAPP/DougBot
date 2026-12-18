# doug-0037: The pace of a conversation with an agent

Status: accepted. This instance's own. 2026-11-19. Builds on ADR 0010 (realtime: a reply shows whole), ADR 0017
(summaries), ADR 0043 (tools on demand), ADR 0112 (a burst read as one request) and the "Automático" model.

## Context

Next to a chat app where every bot answers like a contact, a message to an agent here felt slow and heavy, even when the
agent's work took the same time. Reading the path from a person's message to the first thing they see showed where the
seconds went before the model was even called:

- the burst wait (ADR 0112) held every run started on a person's message for 1.2 s after it when they weren't typing;
- two judges sized every run before its first call, each up to 1.5 s: the tool groups (ADR 0043) and, for an agent on
  "Automático", the model and effort, also for "oi" and "valeu";
- in a thread longer than the context window, the summary of what didn't fit was written again, a model call of up to
  4,096 tokens, before every run, since the newest message is always newer than the summary;
- and through all of it the person saw "pensando…" and nothing from the agent until its whole answer.

The other app answers a request for work in about a second with a short line ("Deixa eu checar."), picked from a list
while a small classifier decides, and its next words are the result. Its prompt tells the bot to carry a task to its end
in the same turn, the request being the go-ahead for every step, and to answer about as long as the message.

## Decision

**What holds a run before its first call gets shorter.**

- The burst grace without typing is 500 ms (`TYPING_GRACE_MS`): long enough for the typing frame the apps send the
  moment a person starts their next message, so "oi" then "preciso de uma coisa" is still one request. Whatever comes
  later still reaches the run through its inbox, as any message mid-run does.
- Small talk (`isSmallTalk` in `quick-ack.ts`: a greeting, thanks, an ok, a laugh or emoji alone, with or without the
  agent's mention, never with a file) asks neither judge: the run lists the core tools and the groups kept from the run
  before (`source: "small_talk"`), and on "Automático" thinks with the small tier at low effort (`SMALL_TALK_CHOICE`).
- A long thread's summary, once one exists, is read as it is and rewritten beside the run (`refreshThreadSummary`, one
  rewrite per thread at a time in a process). What it misses is the newest messages, which the run reads whole. Only a
  thread's first summary is still waited for.

**An agent's first words come in about a second** (`quick-ack.ts`, `quickAck` in the executor's deps, on in the
server). On a new run started by a person's message, outside small talk, background work, long work and agents' own
DMs, a calibrated judge (Jev, `kind: "quick_ack"`, `calibrated: true`) is asked beside the run's start whether the
message asks for work: looking something up, using a tool, making or changing something, several steps. At 0.6 or
more within 1.2 s, the agent posts a line from fixed lists, in the person's app language (else what their message looks
like), never the line it said last. The list is the one for what the message asks, read in code from its words
(`ackKind`: where, how, another question, give me, look, find, fix, make, change, send, read, or none of these), so
"onde eu pego a chave?" hears "Vou ver onde fica isso." and never "Bora, já faço." (addendum 2026-12-09). No model writes it and nothing waits for it: a judge that answers after the run's
first model call has started posts nothing, and one message that started several runs gets no line (two agents would
both say it).

The line is a message of the agent's run with `meta.ack.runId`:

- silent like an agent's sticker after its reply: no notification, no push, no thread assessment, and routed to nobody
  (`message.posted` skips it);
- the apps don't end the run's live line on it (`postedOnTheWay`), so "escrevendo…" stays until the answer;
- no turn in anyone's history (`toTurns` skips it): the run that posted it reads a per-turn note, "You already
  answered", with the line and that its next words are the result itself, never another acknowledgement.

**The prompt asks for the same pace.** "Finish what you start" says the request is the go-ahead for every step it needs,
so the agent never stops between them to ask whether to go on, and that a progress line says where the work stands and
is never a question. An answer is about as long as the message it answers, and has no em dash. Two rules that said
the same in other words were folded in, so a DM "oi" is the same size as before (48,635 characters, `turns-eval`).

## What this does not change

- A reply still shows whole, once (ADR 0010). Breaking it into short messages as each paragraph is done is a separate
  decision.
- The prompt was already split between what holds for the run (cached) and what each turn reads (`turn` blocks, "# This
  turn" on a computer), and the computer brains already stay warm between turns (20 minutes on Linux, where the runner
  reads free memory; 3 elsewhere).
- An agent with a fixed model keeps it for small talk: only "Automático" moves to the small tier.

## Consequences

- A request for work shows the agent's words within about a second of the judge's answer; a greeting is answered by a
  small model with no judge in the way.
- Every request for work outside small talk costs one more Jev call (`quick_ack`), recorded like the other judges.
- A second message sent more than 500 ms after the first, with no typing between, may find the first answer already on
  its way; it joins the run's inbox and is answered in the same run, after it.

## Addendum 2026-12-06: the first words in a CLI session too

**Context.** The line was asked only off a CLI session (`!cliPure`), and since every computer agent thinks as one
(doug-0068), production never posted it: 0 lines and 0 `quick_ack` judgments from 2026-12-04 to 2026-12-06, with
`QUICK_ACK=on`.

**Decision.** A CLI session gets it under the same rules: only for work (`asksForWork`), never for small talk, silent
and out of `toTurns`. The note "# You already answered" is a per-turn block, so the CLI reads it in "# This turn"
(`thisTurnParts`) and doesn't say it again. It is the only judge a CLI session's turn asks; none sizes its work
(doug-0068 §12). Held by `quick-ack.test.ts` ("a CLI session hears the first words too", "a CLI session: small talk").

## 2026-12-17 · Time to the answer

The router and executor start complete in-app questions of at least four words as soon as context is ready.
They also recognize short Portuguese or English questions with an interrogative opening and a final question
mark, such as “Qual o prazo?”. A trailing preposition or an unfinished second thought retains the pause.
The same applies to a sentence of six words ending in a period or exclamation mark and a Portuguese or English
question without punctuation from five words, except when the last word suggests that more is coming.
Short openings, fragments and attachments retain 500 ms. A typing or recording signal already heard after the
message keeps the full quiet window. A later addition reaches the run's inbox. Clients without typing support
retain the full window. Independent reads for the tools, agent, channel and context run together. Session handoff
looks up an author separately only if the page of recent history didn't reach their latest message.

Every agent leads with the answer and its basis. It can use facts already given, including explicit uncertainty,
and still verifies current state and conflicts. The CLI bridge lists `read_artifact` directly when granted, saving
a discovery round for a common read. Shorter descriptions keep the existing prompt budgets.

`packages/engine/eval/reply-latency.ts` measures from posting a synthetic question to the final reply event.
An acknowledgement never stops the clock. The scripted provider measures overhead only. Real model comparisons
use the same provider and cases on both revisions. Use `--chat --reuse` to keep the database and agent while
starting a new conversation for each question. Use `--requests` for direct requests and unpunctuated questions
against the same facts. Inspect the answers alongside the automatic checks.

The server logs `claim_to_first_brain_ms` on the first dispatch of a fresh run, with the brain kind and whether
tool discovery was deferred. Compare with `claim_to_first_delta_ms` for the same run to isolate the wait after
dispatch. A delta can still be working text. Only the posted message counts as delivery.
