# doug-0065: A card never leaves its client's schedule

Status: accepted, 2026-11-23. This instance's own.

## Context

The strategic schedule (ADR 9001 §8) is where the team plans each client's weeks. ADR 9001 already says that a sent card
stays, tied to its post. In practice cards went missing from it: a card sent to the client's approval portal, or approved
there, was gone from its week, and only the post was left at the approval portal. The bridge's contract even said so
("the card this send finishes: it leaves the cards once the send is done"), and the bridge is a separate service this
repository does not hold. The team reads the schedule as the record of what each client gets, whatever stage it is in.
A missing card means a missing post in their planning.

## Decision

A card stays on the schedule, in its list and place, whatever its stage: to do, in production, with the client,
approved, scheduled or posted. Only a person deleting it in the app removes it. That delete cancels its task
(`cancelPortalTask`).

- **Each task keeps where its card stands.** `source.synced.card` also holds the card's list, order, post date, labels,
  members and files (`KeptPlace`, `keptPlaceOf` in `packages/engine/src/portal-card-keep.ts`), written by the pass as
  it already writes the card's side.
- **A card gone with nobody deleting it comes back.** Before the pass gives a post without a card a new one, it runs
  `restoreVanishedCards`, which looks at every portal task made in the last 45 days that is not canceled and whose card
  id the portal no longer has. It makes the card again from the task: title, description, production day, kind, the
  kept list and order, the post it was tied to and the same task. When no list was kept (cards lost before this
  decision), the card goes to the week its date falls in: the list's own week, else a range read from its name
  ("SEMANA 23/11 ate 27/11", `weekOfName`). When the post already has a card the pass gave it, that card is the lost
  one: it takes the old task and the old week, and the duplicate task is canceled. The post is found from the kept item,
  or else as the one post of that title.
- **Guards.** A client the portal answers with no cards at all is not believed and nothing is made for it. At most 40
  cards are made in one pass. Material shelves are never a target.

## Consequences

The schedule heals within one pass (about 20 s) whatever removed the card. That includes the bridge, an agent's
`portal_card` delete and a delete at the portal's own site. A card removed on purpose anywhere but in the app comes
back. To remove one, a person deletes it in the app. The bridge should still stop dropping sent cards: the contract's
comment now says that a sent card stays.
