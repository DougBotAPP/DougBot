# doug-0258: The cheap model talks, and never works

Status: accepted, 2026-12-31. Off by default. This instance's own. Builds on ADR 0095 (agents asking agents), doug-0052
(which model answers what), doug-0225 (models by tier) and ADR 0053 (one policy table for every tool).

## Context

An agent another one asks something (`ask_agent`) answers on its own AI, often the largest model of its plan, even to
say a date. The smallest model of the same maker answers that as well for a small part of the price. But the run that
answers is the run that works: choosing a small model for "the conversation" would leave it holding the browser, the
shell and the send button as soon as the question hides a request. How a question is worded doesn't tell: of the
questions between agents in one busy workspace over 30 days, about half ended in an action.

## Decision

With `AGENT_TALK_LANE` on (everywhere, or for the workspaces it names), a run that only questions woke starts as a pass of the small tier of the asked agent's own
AI (`talk-lane.ts`), by tier and never by name, so it follows the model list.

- **It may only read.** The Tool Gateway asks `talkAllows` before anything of a call runs or asks a person: what the
  policy table knows as a read, the tool search, and the run's own goal and status. It is an allowlist, so a tool
  nobody classified, a connected app's write, a command, a browser or a message to anyone is refused. A computer's turn
  also gets the locked `chat` profile: none of the CLI's own tools.
- **Its first try to act ends the pass.** The call doesn't run, every later call is refused, reads included, and the
  turn is cut. The run then starts again, whole, on the agent's own AI and its ordinary rules. It is given nothing the
  small model wrote or read. The same happens when the small model says `Status: partial` or `blocked`, answers
  nothing, fails, or something else reaches the run meanwhile.
- **Order of the hand-over** (`handToWork`): the pass's tool tokens die first, then the transcript and session are
  cleared and the state says `work`, in one transaction. A CLI slow to die can't act once the rules open.
- **Its session is its own.** The pass opens a session with an id no other AI of the run uses, never the agent's CLI
  session, and leaves none for a later run. With the same id the CLI would resume the small model's conversation.
- **Never for** work handed over (`tell_agent`), the right hand, routines, tasks, a custom endpoint, or an agent whose
  AI has nothing smaller.

The state is kept on the run's steps (`context`, `data.talk`), so any process judges a call the same way and people can
see which AI talked and which one worked. No table or migration.

## Measured

`bun run eval:talk`: 44 invented requests in Portuguese and English on Claude's three tiers, graded by facts and by the
exact actions done. The 14 hard ones ran twice, so 58 answers a side.

| | Right | Cost at API prices |
| --- | --- | --- |
| Small, every tool open | 54/58 | $0.04 |
| Medium alone | 58/58 | $0.81 |
| Large alone | 58/58 | $1.56 |
| Small talks, medium works | 58/58 | $0.31 |
| Small talks, large works | 58/58 | $0.58 |

The small model got no action through the lock. With every tool open its four misses all said `partial` or `blocked`,
which under the lock hands the question over. The company is invented and small, with short prompts: this shows the lock and the hand-over work, not
how well a small model reads a real workspace.

## Consequences

- A question that needs an action waits for the pass first: about 10 seconds more in the eval (16 instead of 6).
- A small model that is wrong and sure of it isn't caught. That is what to watch before turning it on for everyone.
- The saving is small by itself. In that same workspace, questions answered with reads alone were about 8.5% of what
  agents spent on each other; work handed over was about 76%, and this doesn't touch it.
