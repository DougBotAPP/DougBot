# doug-0220: Google Slides edits shown slide by slide, and undoable one by one

Status: accepted (2026-12-21) · This instance's own

## Context

Google Slides came through Composio (ADR 0107) with its raw `PRESENTATIONS_BATCH_UPDATE`. An agent changed a
presentation with it, a person approved the call, and "Alterações" (doug-0219, decision 13) stayed empty: the card had
shown the call's parameters, and nothing was kept of what changed.

## Decision

1. **Three tools** (`packages/engine/src/connectors/composio-slides.ts`) on every Google Slides connection through
   Composio: `slides_read`, `slides_edit`, `slides_undo`. The raw batch update leaves the preset's actions: `slides_edit`
   is the only way an agent changes slides.
2. **The agent writes Google's own requests** (`presentations.batchUpdate`), not a language of ours: models know them,
   and they reach everything Slides has.
3. **The server runs them on a copy** (`connectors/native/google/slides-plan.ts`, pure) and tells what differs, thing by
   thing: a text box or table cell, a slide or an element put in or taken out, a slide whose looks change. That is the
   card, the list and the undo. A slide, a group or a table row taken out shows every word it had, also when the same
   edit cleared it first; a link or a picture shows its address; a slide that moves says from where to where. **What the
   card couldn't tell is refused**, never written as something milder: only the kinds in `STEPS`, `CREATES` and `LOOKS`
   run (so not `replaceImage`, `insertComment`, alt text or hiding a slide), nor `replaceAllText` by pattern, rows and
   columns of a table with merged cells, `snake_case` fields, layouts and masters. `replaceAllText` is written with the
   slides named, so it reaches nothing else.
4. **Always a card**, and one word that lifts the wait (amended 2026-12-21: at first there was none, and a person
   pressed Approve on every small edit). `slides_edit` and `slides_undo` have a `preview`, so they ask by choice
   (doug-0219, decision 4), and an edit without its approved card writes nothing. **"Aprovar sempre nesta
   apresentação"** works as doug-0219's rule for a document: one agent, one connection, `slides_edit` and one
   presentation (`google-slides:<id>`, `presentationRuleTarget`); each edit still gets its card, already approved;
   turned off in the presentation's panel, on the agent's page and in Governance. **What it never covers**
   (`needsLook`, read from the requests), whose card doesn't offer it either: anything taken out (`deleteObject`, a
   table's row or column) and external `contentUrl` updates. A `createImage` request offers a separate scoped rule
   (`google-slides-images:<id>`) so a general editing rule never silently starts permitting web image imports.
   Changed looks and slide moves are covered. An existing image's position and size can be put back from its saved
   transform. Withdrawing a newly inserted image also reverts image transforms on the same slide in that edit, if all
   affected objects still match their post-edit state. `slides_undo` always asks.
5. **Written to what the card showed.** Each change keeps a print (`seen`) of the thing as it was; when the edit runs
   and one differs, nothing is written. The write is pinned to the revision (`writeControl.requiredRevisionId`), and
   read and planned again when someone typed elsewhere meanwhile.
6. **Undo by thing.** After the write the presentation is read again and each change keeps a print of how it was left
   (`google_slide_edits`, `EXTRA_COLUMNS`). It goes back only while it stands so: a text gets its old words and styles,
   something added goes out. Google has no request that brings back a deleted slide or old looks, so those say they
   can't go back (`noWayBack`) and point to the version history. A text that isn't what the plan expected, or that lost
   a slide number, keeps no way back rather than a wrong one; nor does something added when the reading after isn't the
   very revision the write left. A table cell has no name, only a place, so its print holds the table's size and the
   other cells of its row and column: a row someone put above it stops the undo.
7. **A newer request replaces an older one** still waiting only when it changes the same things again from the same words
   (`replacesSlidesEdit`), not because both name one revision.
8. **The same list** (`connectors/google-slides-requests.ts`): the Docs routes take `kind=presentation`. An edit belongs
   to the conversation its card is in; a private one never shows, goes back or is undone from another.

## Consequences

- Edits made before this, or by the raw action, never show in the list: nothing was kept of them.
- Not here yet: what a deleted slide held can't be made again from its reading; Sheets; agents reading a slide's picture
  before and after; the phone app's list.
- `apps/web`'s `<Trans>` checks sit near TypeScript's instantiation limit: new i18n keys can break the typecheck in a
  file nobody touched (`TS2589`). It depends on how files fall among the checkers; try `--checkers 1`, 4 and 8.
