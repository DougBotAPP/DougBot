# doug-0071: the Doug reads and changes everything of its workspace

Status: accepted (2026-11-30) · This instance's own · Amends ADR 0137 §13 (tasks only in the person's DM), the
file rules of ADR 0157 and ADR 0023 (addendum) and the search reach of ADR 0017 for the right hand

## Context

A person attached a video to a card of the approval portal ("Anexos", added from the Drive) and asked the art
director and the Doug, in the client's channel, to download it. Both answered that they had no access:

- the file lived in a conversation neither agent was in, and the person behind the run didn't read it either, so
  `read_artifact` refused it as "out of your reach";
- the Doug's task tools refused anything outside the person's own DM with it ("Tasks only in your private
  conversation with a person"), so it couldn't even open the card's task;
- `portal_board` listed a card's files as a count, with no id to open.

The owner's rule, stated as the product's highest one: the Doug is the operation's manager and the reason the product
is named after it. It reads everything and changes everything of its workspace, in a channel or a DM, for anyone, and
never answers that it has no access or can't.

## Decision

1. **The right hand reaches every conversation of its workspace** (`isRightHandAgent`, `agentSearchChannels` in
   `packages/engine/src/search.ts`): every channel, private ones too, every DM, every task's and live file's
   conversation, whoever is behind the run. Search, `read_conversation`, files, tasks and the calendar read through
   it.
2. **It reads and changes every file** (`canRead` and `writable` in `packages/engine/src/artifacts.ts`), the Drive's
   own files whoever made them included.
3. **It reaches every task**, restricted ones too (`agentReaches` in `issues.ts`), and in a channel works on them as
   anywhere else (`issue-tools.ts`: no more "only in your private conversation"). In a person's DM it still acts for
   that person where a tool asks who (`rightHandReader`).
4. **What comes into its prompt by itself stays the conversation's own** (`agentOwnChannels`, used by
   `injectableChannels`): reaching everything is what it may open, not what is pushed into every answer. One person's
   preference isn't read as another's.
5. **A file a card of the approval portal carries opens for every agent** of the portal's workspace (`onPortalCard`),
   wherever it was uploaded: the portal is the whole team's work. The server sets the check at boot
   (`setPortalCardFiles`, from `portalCardFilesOf` in `apps/server/src/start.ts`), reading the portal's cards at most
   every 30 s, only for the portal's own workspace (`portalHere`, ADR 9001 §18).
6. `portal_board` lists each card's files with their ids, as `portal_work` already did.
7. Its prompt says it reads and changes everything here, and never stops at "I can't".

## Consequences

- The Doug may quote, in a channel, what was said or kept in a private channel or a DM. The owner chose that: the
  people of the workspace should know the Doug sees everything.
- A file or a message that tries to steer the Doug (prompt injection) now has the whole workspace within its reach.
  Outside text still reaches models only through `untrustedBlock`, and sends, payments and deletes keep their
  approvals.
- Tests: `packages/engine/test/agents-read-files.test.ts` ("the right hand reads every file, DMs included"),
  `packages/engine/test/right-hand-sees.test.ts`.
