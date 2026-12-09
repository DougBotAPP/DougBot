# doug-0162: Approvals in words

Status: accepted (2026-12-09). This instance's own; extends ADR 0015 ("Aprovar sempre") and ADR 0173, and the rule of
`run-hold.ts` (docs/adr/doug-0152-task-scoped-cards.md).

## Context

An approval card was the only way to decide an approval. Text never decided one: a run waiting on a card takes no new
messages, and every agent read "a yes in the chat approves nothing". People found this tiresome:

- A person wrote "Aprovado! Pode postar tudo. Não me pede para aprovar um por um". They still got one card per image
  (well over a hundred), because each post is its own call and each call asks.
- The Doug kept asking them, days later and across conversations, to press cards they had already answered in words.
- "Aprovar sempre" lasts for good and covers every conversation. That is more than "this batch, here".

## Decision

1. **`decide_approvals`, a built-in tool on every brain.** The agent calls it when the person who decides says yes or
   no in their own message. It decides that person's waiting cards through `decideApprovals`, exactly as if they had
   pressed each one: the same permission checks, audit rows, resumes and events.
   - **Which cards.** By default, every card still waiting in this conversation that was asked before the person's
     message, so a card they could not have seen is never decided. Named ids may point anywhere, so the Doug can act
     on what `offer_approvals` showed.
   - **Whose words count.** Only a run whose trigger is the person's own typed message, at high trust, with nothing
     others wrote read or written into it (`ownWords`, ADR 0092 §5). Any other run is refused with "ask them to press
     the cards".
   - **No routines.** A routine's run cannot call it: the tool belongs to the run policy's `here` set.
2. **A yes for the next calls, in this conversation, for 12 hours (`approval_grants`).**
   - **`next_too`.** Each approved card that offered "Aprovar sempre" (`approvals.approve_always`) keeps its kind for
     the same agent, conversation and connection until `expires_at`.
   - **`tools`.** Keeps the agent's own tool names, ahead, for any action of them (`*`). A command's kind is never
     covered this way, only by exactly the kind a card approved.
   - **The Tool Gateway.** It checks grants right after "Aprovar sempre" rules, with the same kinds (`rememberKinds`).
     So nothing a rule could not lift is lifted: DLP, the workspace's mandatory approvals, the data catalog, an agent
     that always asks, mailboxes and our asking tools still ask.
   - **Read fresh on every call.** A grant whose person no longer decides that agent's approvals covers nothing.
   - **Audit.** A call that runs under a grant names it (`approvalGrants` on its `tool.call` row) and shows who said yes.
   - **Storage.** The table is made at boot (`EXTRA_COLUMNS`), carries `org_id`, and is erased by a workspace reset.
3. **What agents read.** Every agent that asks before sensitive actions, and the Doug, reads the same rule: when the
   person already said yes or no in words, decide with `decide_approvals` and never ask again for what they answered.
   An agent still never asks first in text. A yes written before a card exists approves nothing.

## Consequences

- A person's clear yes or no in the chat ends the waiting. One "não me pede um por um" covers the rest of that batch
  here, and nothing else.
- Misreading is bounded:
  - Only the cards waiting before the message are decided.
  - Only the decider's own typed words count.
  - The next calls are covered only for kinds already approved on a card, or tools the person named, and only here
    and only for 12 hours.
- Left for later: a button on the card ("Aprovar os próximos desta conversa") doing the same as `next_too`.
