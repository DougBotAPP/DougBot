# doug-0106: the files of the team's own work open for the whole team

Status: accepted (2026-12-02) · This instance's own · Extends doug-0071 §5, doug-0014 §2 and the file rules of ADR 0157

## Context

A video attached to a card of the approval portal, to a task (or kept in a review) stayed shut to every agent that
wasn't in the conversation it came from, and the person behind the run often didn't read that conversation either:
`read_artifact`, `import_file` and `share_artifact` refused it as "out of your reach". Around it:

- `portal_board` showed a card's files and hid the cards the team had sent or finished, and a deleted card took its
  record, with the list of its files, away;
- no tool opened one card by its id (`c-…`, a UUID, or the `up-…` of the post it became);
- `list_issues` named no attachment of a task, of its conversation, of its reviews or of the card it came from.

doug-0071 §5 opened the files of a **live** card for every agent (a reader the server installs at boot,
`onPortalCard`). Nothing covered a card the team had sent, archived or deleted, the files of a task, what the
members themselves read, and that reader took the portal whole, a client's finance included.

## Decision

1. **The files of the team's own work open for every member and agent of the workspace, wherever they were made**
   (`onTeamWork` in `packages/engine/src/artifacts.ts`: `canRead`, `share_artifact`, and a person's own read):
   - a **card of the portal**: a live one (doug-0071's reader), and one the database keeps (the embedded portal's cards,
     and `portal_card_archives`, §3);
   - a **task the whole workspace sees** (not limited to some people, not tied to a private conversation): the files
     attached to it, those of its conversation, and those of the card it was made from;
   - a **review**, which every member already sees (doug-0014): its versions, sources, slides, cover and notes' files.
   The same rule, as SQL, lists those files in the Drive for whoever may read them (`teamWorkAttachmentSql`). Both are
   in `packages/engine/src/portal-attachments.ts`.
2. **Never through this rule:** a client's **finance** cards and their files (ADR 9001 §21: the reader, the SQL and the
   archive all leave them out, whatever portal the reader is given), a task limited to some people or tied to a private
   channel or DM, a file of a private conversation that none of the team's work carries, and a file in the trash. The
   portal's own workspace only (ADR 9001 §18): another workspace on the server reads none of its cards' files.
3. **A card that is deleted stays readable.** `safeDeleteCard` and the embedded portal's `deleteCard` keep a snapshot
   of a non-finance card, with its list of files, in `portal_card_archives` before it goes (best effort: a snapshot that
   can't be saved never keeps a card from being deleted). A card deleted at a bridge, or before this table existed, is
   rebuilt from the task made from it (`issues.source.synced.card`). The recoverable file backups (`portal_card_file_backups`) are
   another thing: they restore files onto a card; this one lets agents read what a card held.
4. **A person puts on a card only a file they read themselves** (`POST` and `PATCH …/portal/cards`): since the card
   carries it for the whole team, an id out of the person's reach is refused as a file that isn't there. A card's own
   files, already open to the team, stay as they are whoever saves it next.
5. **The tools say what is there.** `portal_board`, `portal_work` (`card`) and `portal_card` (`read`) open one card by
   its id, the post it became or its task, sent, archived or deleted too, with every attachment and its artifact id
   (the card's, its reviews', its task's); `portal_board(client)` gives each card's and each sent post's files their
   ids; `list_issues(issue)` lists a task's attachments and the card it came from; `get_board_card` sends a portal
   card's id to those tools.

## Consequences

- A file attached to a card in a private conversation is readable by every member and agent from then on. That is the
  point: the portal is the whole team's work (doug-0071 §5). Taking it off the card closes it again, unless other
  team work still carries it; the person who puts it on must read it first (§4).
- A live bridge card's files open up to 30 seconds after it is attached (doug-0071's read is kept that long); the
  database's own cards and every task open at once.
- The right hand already read every file of its workspace (doug-0071 §1–2) and keeps doing so.
- A change to who may read what is a change to this ADR. Tests: `packages/engine/test/portal-attachments.test.ts`
  (agents, people, finance, restricted tasks and tasks tied to a private channel, trashed files, deleted cards,
  `import_file`) and
  `apps/server/test/portal.test.ts` (the card routes, the boot reader).
