# doug-0235: What a reply leaves undone is read in code

Status: accepted, 2026-12-24. This instance's own. Completes [0097](0097-continuation-controller.md) where no judge
reads the end of a turn ([doug-0068](doug-0068-agent-as-cli-session.md),
[doug-0098](doug-0098-agent-communication-policy.md) §3), as [doug-0215](doug-0215-whoever-asks-is-heard.md) §2 did for
one rule.
Code: `packages/engine/src/loose-ends.ts`, `unblock.ts`, `continuation.ts` (`TurnEnd.loose`, `untold`, `keepPromise`),
`follow-through.ts` (`keepPromise`), `consultations.ts` (`liftsOf`), `notices.ts` (`liftRules`), `executor.ts`.

## Context

An agent that runs as a CLI session has no judge at the end of its turn, on purpose: one on every reply cost more than
it caught. What the judge did catch then went out as the end of the work. "Vou verificar e te aviso" ended the run with
nothing set to bring the agent back, and the person waited for nobody.

One server, counted from stored runs with no text kept:

- 21 days, 2,181 turns that ended with no judge: 20 promised work or a word later with nothing to bring the agent back,
  one gave up with nothing tried, one asked leave for what had just been asked. In the same month the engines that are
  judged were sent back 117 times for a promise, 597 for a give-up and 460 for an act no call did.
- 21 days, 316 answers between agents that came back blocked or partial with an `Unblock:` line: 31 named another agent
  as who could lift the block. In 15 of them nobody told that agent, and the person got a message to pass on. Another 8
  waited on the very agent that had asked.

## Decision

1. **The reply's words and what the run did, never one alone.** `looseEndsSaid` reads four things in the text, in
   Portuguese and English: a promise (`promiseIn`), a give-up (`givesUp`), leave asked for what was just asked
   (`asksLeaveForTheRequest`) and an act it says it did (`claimsTheAct`). `looseEndLeft` then looks at the run: a promise
   stands only while nothing brings the agent back (a return, a routine, a hand-off, a card), the others only while no
   call of the run could have done it. A question, an offer, a step that is the person's, a way of working ("a partir de
   agora"), a secret rightly refused and a file that never came are none of these.
2. **Only where no judge reads the end**: a CLI session, or an install with no judge. A judge that runs decides as
   before. `CONDUCT_JUDGES=off` turns this off as well, and routines, missions, plan mode and compaction keep their own
   endings. This is code's bound, like the step limit, not a judge brought back: no model call, no prompt text, and a
   tenth of a millisecond on a reply that leaves nothing open, with no query.
3. **Once of each per run**, within the bounds and with the words 0097 already has. After that the reply goes out.
4. **A promise that gives a time is kept by the server.** "Te aviso às 18h" sets the `follow_up` the agent didn't set,
   at that moment on the person's clock and up to a day ahead (`promisedAt`), and the run ends. A time under an hour
   for work it can do now is only a guess of how long it takes: it is sent to do it, and the return is set if it ends
   the same way again. An hour with no day that passed in the last four is a slip, not tomorrow's: it is asked again. A
   promise that waits on somebody else ("assim que ela responder te aviso") gets a look three hours on, or the next
   morning when that falls outside the day, three times at most and silent while there is no news. The same holds where
   a judge says `continue`. Nothing is set between agents, in background work, past a stretch's limits or where a
   routine already runs there at that hour.
5. **A block a teammate can lift goes to that teammate.** When the `Unblock:` line opens with another agent as who acts
   ("O Operador publica o arquivo") or with a word only it can give ("OK da Rosa"), the notice says to tell that agent
   now and the person in one line who has it. A reply that still leaves it to the person, with nobody told, goes on
   once, on every engine. A block that waits on the asker itself is its own to do. An agent named in passing is nobody's
   cue, and neither is one the asker answers to or one already on it. It goes by an ordinary `tell_agent`: that agent's
   permissions, its approvals and the mark of what was read outside (ADR 0117) hold as for any hand-off.
6. **Clear or nothing.** A wording it doesn't know ends the turn as before. Every kind of reply that looked like one of
   these and wasn't is in the tests.

## Consequences

- `cli-session-pure.test.ts` says so on purpose: a finished reply still takes one turn and no judge, and a promise
  nobody would keep now takes a second turn, by code. With `CONDUCT_JUDGES=off` it still ends.
- About 1 turn in 100 of these agents gets one more turn of its model.
- An agent made before has it too, on every engine and install: there is no setting.
- Other languages than Portuguese and English are read as before.

## With it, 2026-12-24

The same change removed other places where an agent stopped for want of a detail, each in its own record: a secret
request that outlives the wait ([0027](0027-secrets-to-agent-computers.md)), what an agent may keep as its own finding
([0167](0167-memory-that-proves-itself.md), [0117](0117-injection-hardening.md)), the page an address was meant to be
([0109](0109-resourceful-agents.md)), a browser read that never comes back with nothing
([0040](0040-agent-browser.md)), the conversation a name stands for ([0138](0138-message-links.md)) and a call that only
misses a formality ([0015](0015-tool-gateway-and-approvals.md)).
