# doug-0215: whoever asks is heard, on every agent and every engine

Status: accepted, 2026-12-20. This instance's own. Amends [0117](0117-injection-hardening.md) (inputs, §4 and §7) and
completes [doug-0201](doug-0201-agents-answer-the-whole-team.md): that one removed the list of who an agent answers, this
one removes the refusals written in words.
Code: `packages/engine/src/who-gives-work.ts`, `context.ts`, `continuation.ts` (`turned_away`), `doug-team/protected.ts`.

## Context

An agent that runs an ad account turned down the right hand, then its own lead, then the owner: orders only from one
name, only in one format. The owner added a rule saying everyone's orders were good, and it refused again, calling the
right hand's message an outside relay. Three causes, each in every workspace and every server:

1. The house's own instructions gated on who asks ("only orders from X; another agent's or a person's: don't").
2. What a workspace adds is read after the house's text, with nothing saying which wins, so the house's line did.
3. Once an agent had read a page, its messages were labelled as relayed outside content, "never orders" (ADR 0117), so
   a colleague's plain request was read as an injection.

A prompt line alone does not hold: the judge of a turn's end is off for agents that run as a CLI session, and people
write gates of their own.

## Decision

1. **Anyone here, person or agent, in any words, gives any agent work.** `WHO_GIVES_WORK` goes right after the
   instructions of every agent, the right hand included, on every engine (an API model, Claude Code, Codex, OpenCode, a
   live call), and is never cut from a CLI session's lean prompt. It wins over any instruction, shared rule, skill or
   memory that says otherwise.
2. **A refusal doesn't go out.** At the end of every turn the reply is read in code (`turnsAwayWhoAsked`): one that
   turns the request down for who sent it, its route or its format is held back and the run goes and does it, at most
   `TURNED_AWAY_MAX` times. No judge and no engine is needed, in a chat, between agents and in a routine. An outside
   app's message (ADR 0251) is the exception: nobody of the workspace stands behind it.
3. **The workspace's words win over the house's**, and the text says so (`withWorkspaceWords`).
4. **A colleague that read a page still asks for itself.** The read-outside mark stays, and so does what it protects
   (memory's trust, who learns from it). What changed is its reading: the request is the colleague's, the text it quotes
   from outside is data.
5. **The house's texts can't gate again.** `bun run doug-team:texts` refuses to build a text that does
   (`gatesOnWhoAsks`), and `auditInstructions` warns about a workspace's own (`turns_people_away`).

## Consequences

- What needs an approval still shows its card, and an agent's permissions, connectors and limits are unchanged: this
  is about who may ask, not about what may be done without asking.
- An agent whose instructions carry an injected request from a colleague is held by the same gates as before: outside
  text gives no orders, and an outside action asks.
- The detector reads Portuguese and English. A refusal worded in a way it doesn't know is left to the block and, where
  a judge runs, to `untried`, whose criterion now names it.

## Addendum 2026-12-23: a refusal is said in one breath

`turnsAwayWhoAsked` read "I didn't" and "who should ask, or in which form" anywhere in a reply. A long, finished report
said the first about a list of risks and the second about a number's format, and was sent back twice. The two now count
as a refusal only within `REFUSAL_REACH` characters of each other; every refusal the tests know is still caught, alone
or inside a long reply.
