# doug-0233: Google Docs edits by excerpt, previewed on the card and undoable

Status: accepted (2026-12-20) · This instance's own

## Context

The native Google Workspace connector (doug-0099) could read a Google Doc (exported as Markdown) or replace its whole
content (`drive_update_file`). Replacing a document to change one sentence loses its formatting, comments' anchors
and anyone's edits made in between, and the person approving it sees only the call's parameters, not what changes.

## Decision

1. **Three tools on the Docs API v1** (and `docs_view`, decision 12) (`packages/engine/src/connectors/native/google/docs.ts`), under the Drive scope
   the connection already has (`https://www.googleapis.com/auth/drive`, which the Docs API accepts; no new permission
   bundle):
   - `docs_read {document, tab_id?}`: a Docs link (`/document/d/<id>/`, `?tab=` kept) or an id; the title, the
     `revisionId` and each paragraph numbered with its `startIndex`–`endIndex`, inside `untrustedBlock`.
   - `docs_edit {document, revision_id, operations}`: up to ten `replace_text`, `insert_text` (after an exact anchor,
     else before the body's last newline), `delete_text` and `format` (bold, italic, `HEADING_1..3`/`NORMAL_TEXT`,
     bullets) on exact excerpts. Each excerpt must occur exactly once in the text as read (never `replaceAllText`);
     overlapping operations, an excerpt across a table cell's edge and the body's last newline are refused. The edit
     is one `documents.batchUpdate` with `writeControl.requiredRevisionId` = the revision it was planned on, its
     requests from the last place to the first. The document may move while the card waits (decision 10).
   - `docs_undo {edit_id}`: applies the stored inverse changes where what the edit wrote stands now, pinned the same
     way. Changes elsewhere don't matter; a piece someone changed refuses the whole undo, never overwritten.
2. **One pure plan** (`docs-plan.ts`): the document as text with each character's index (UTF-16, as Google counts),
   the operations resolved to changes at fixed indexes, the requests, the preview and the inverse all come from the
   same resolved changes. The preview's "after" is the document with those very requests applied
   (`applyRequests`), so what the card shows is what Google gets.
3. **A preview on the approval card, generic** (`ToolDefinition.preview`, `NativeTool.preview`): a tool may read, on
   the server, what a call will change before its card. The gateway stores it in `approvals.preview`
   (`ApprovalPreview`: a target and changes with `before`/`after` `{lead, text, tail}`), the API returns it as
   `Approval.preview`, the web card draws it (`ApprovalChanges.tsx`). A preview that can't be made (an unclear
   excerpt, no access) refuses the call before any card. Other requests are untouched (`preview`
   null).
4. **A previewed call asks a person, unless someone already let it in** (amended 2026-12-21 and 2026-12-24). A word in
   the conversation never lets one in, nor does an approval ahead (`ahead` is off for it) or a routine's own action. What does, on a routine's run too:
   - **An agent set to "Nunca perguntar"**, which asks for nothing anywhere else either. Its edit has no card, is
     written against the same revision and is kept to undo.
   - **"Aprovar sempre neste documento"**, on a `docs_edit` card, never on `docs_undo`: an ordinary rule
     (`approval_rules`) of that agent, that connection and that document, whoever says it. It is listed and turned off
     on the agent's page and in the panel.
   - **"Aprovar sempre neste arquivo"**, the panel's switch, an administrator's alone (`google_file_edit_rules`): the
     workspace, file kind and document ID, for every agent with editing access to it, across tabs and connections, as
     the switch says. Sheets also scopes it to a connection and its connected account. Its range actions do not use the
     Docs preview and undo flow. Resetting the workspace erases these rules.
   - None grants new access. Other documents and undo still require approval.
   - Workspace approval requirements and the agent's always-ask setting still apply. Turn the rule off in the panel
     to request approval again.
   - **It skips the wait, nothing else.** The edit is previewed as for a card (a changed or unclear excerpt is refused
     with nothing written), pinned to its revision, and written to `approvals` already approved, with the rule
     (`rule_id`). Its card goes to the conversation with the before, the after and "Desfazer", and nobody is notified.
     A card of its own, never joined to one that waits.
   - A document's title may come from someone's private conversation and its id opens a document shared by link: the
     lists of rules name them only to who decides the agent's approvals.

   When approved, the run finds the approved excerpts again
   in the document as it is then (decision 10): what enters is what the card showed, or nothing.
5. **Undo kept in our database** (`google_doc_edits`, made by `EXTRA_COLUMNS`, erased on a workspace reset): the
   document, tab, connection and account, the revisions before and after, the changes and their inverse (styles put
   back run by run, a field with no value returning to the paragraph style's). Each inverse change also keeps what
   stood around it (`near`, in the same `jsonb`), which is how it is found after the document moved. The edit id is in
   `docs_edit`'s answer.
6. **Two Google accounts**: a 403/404 that isn't a missing bundle, a rate limit or a disabled API says which account
   tried and names the workspace's other Google connections and their tool prefix (`NativeCall.otherAccounts`).
7. **A disabled API** (`SERVICE_DISABLED`, "has not been used in project") reads, for every Google tool
   (`googleApiDisabled` in `oauth.ts`), as: whoever runs DougBot turns that API on in the Google Cloud project of the
   server's Google sign-in; reconnecting doesn't help.

8. **Through Composio, the default** (the one-click Google Docs connection, ADR 0107): the same tools on every
   Google Docs connection made through Composio (`packages/engine/src/connectors/composio-docs.ts`,
   `createComposioDocsToolSource`, named with the connection's prefix: `<prefix>_docs_read`, `_docs_edit`,
   `_docs_undo`), held as that connection's tools are (`custom:<id>:read|write`, its grants, its personal holder).
   - **One transport, two ways** (`DocsTransport { get, batchUpdate }` in `docs.ts`): the native connection goes
     straight to Google with its token (`googleDocsTransport`); a Composio connection runs three of Composio's own Docs
     actions as its connected account, at the toolkit's pinned version: `GOOGLEDOCS_GET_DOCUMENT_BY_ID` with
     `includeTabsContent: true` (the document as Google gives it: tabs, indexes, `revisionId`) and
     `GOOGLEDOCS_UPDATE_DOCUMENT_BATCH` with `requests` and `write_control.requiredRevisionId` (Google's own
     `batchUpdate`, refused by Google when the revision moved). The plan, the card's preview and `google_doc_edits`
     are the same.
   - **Not five of the other Docs actions** (`GOOGLEDOCS_INSERT_TEXT_ACTION`, `REPLACE_ALL_TEXT`,
     `UPDATE_DOCUMENT_SECTION_MARKDOWN`, `INSERT_INLINE_IMAGE` and `DELETE_CONTENT_RANGE`) leave the preset: none gives the indexes nor pins a write to a revision, so none can
     promise that the card shows what Google gets.
   - **`GOOGLEDOCS_UPDATE_DOCUMENT_MARKDOWN` stays, asking as before**: it rewrites a whole document, which no edit by
     passage does. Its card has no before and after, and it cannot be undone from DougBot.
   - **Two more stay, and ask before they write** (`GOOGLEDOCS_CREATE_AND_POPULATE_TABLE` and `GOOGLEDOCS_CREATE_TAB`, in the preset's
     `ask`): `docs_edit` has no operation that makes a table or a tab, so removing them would take the ability away.
     They are ordinary asking actions of the connection, not edits by passage: their card names the connection and
     the action and lists the call's arguments (the document's id, the tab's title or the table's content), with no
     before and after and no entry in "Alterações", so **they cannot be undone from DougBot**. "Always approve in
     this file" does not apply to them (it resolves only for `docs_edit`'s validated preview), so each call asks, unless a person pressed the
     card's own "Aprovar sempre", which keeps the action by its name for that agent and holds for any document, as for any asking action. A later
     `docs_edit` reads the document again at its new revision and a table or a tab changes none of its passages, so
     it, and the undo of an earlier edit, keep working (tested with a table and a second tab in the fake document). `UPDATE_DOCUMENT_BATCH` is marked deprecated by Composio in favour of
     `UPDATE_EXISTING_DOCUMENT`, which takes no `write_control`; we keep the pinned one at the pinned version.
   - **Nothing new on DougBot's connector relay**: a server without a Composio key of its own runs these actions
     through the relay's existing `/tools/execute` (any action of the account's toolkit), counted and limited as any
     action. Agents don't get `UPDATE_DOCUMENT_BATCH` itself (it is not in the preset's actions).
   - **Google's refusal through an action** comes back as Composio's error text (`successful: false`): the status
     and Google's JSON are read from it (`docsRefusal` in `composio-docs.ts`); a revision that moved is planned again
     (decision 10), and so is a bare 400 on a write, but only if the document is seen to have moved; a 404/403 on the document as "this account can't open it" (the next account is
     tried), a write with no readable answer as "may have gone through, read again".
   - **Which account opens a document**: a workspace may connect Google Docs with several Google accounts. A call
     tries the account that opened that document before, then its own connection's, then the run's other Composio
     Google Docs connections with the same holder (the team's, or one person's: so the card's approvers are the
     same) whose same tool the agent may use, and uses the first that opens it. The choice is kept in the process's
     memory per workspace and document (at most 5,000), and after a restart the account of the document's last edit
     (`google_doc_edits.connection_id`) is tried first: no new column, since a lost or wrong choice costs one read
     more and never a wrong write (every account is tried by reading). An account that stopped working is marked to
     reconnect and skipped. When none opens it, the refusal names every account tried, the ones to reconnect and the
     tools of the run's differently held connections. An edit is undone through the account it went through.
   - **Errors on this way never ask anyone to change Google Cloud**: Composio's Google app is not ours; a refused
     Docs API reads as "try again later, else reconnect".

9. **The document beside the conversation** (step 2): a `docs_edit`/`docs_undo` approval's card carries "Ver no
   documento" (decided: in its result line, with "Desfazer" once the edit went through), and a Google Docs link in a
   message carries a card, "Abrir ao lado" (`GoogleDocCards`), before any edit. Both open the document in the
   conversation's side panel (docked beside it on a wide window, a sheet on a phone; `GoogleDocPanel`, held by
   `ChannelPage` through `GoogleDocPanelContext`; where no conversation holds it an edit's card links to Google Docs).
   The card goes only while that file is in sight: not under an agent's page (opening it takes that page's place), and a
   link to another sheet or slide of the open file is still offered, and moves the same frame there (`googlePlaceOf`).
   - The server reads it now (`connectors/google-doc-view.ts`): by the approval, through the edit's account and only
     for who can see the approval (`GET /approvals/{id}/google-doc`); by the link, through an account the person may
     use (`GET /google-docs/{documentId}`): their own, or a team one when they manage connectors or talk to an agent
     that holds `docs_read` on it, which is what asking that agent already gives them. `GET /google-docs` says whether
     there is any, and without one the link stays a link. Opened by its link, the panel follows the newest edit asked
     on that document that the person may see.
   - Paragraphs come as runs of text with the edit's excerpts marked where they stand now: `pending`, `changed` (what
     it wrote) and `removed` (text it took out). It is `stale` only when someone changed the very excerpt a waiting
     edit changes, and `changed_since` only when someone changed what an edit wrote. No HTML from Google reaches the
     page.
   - The panel asks again every 4 s, also with the window out of focus (the person writes in Google Docs beside it),
     10 s after two still minutes, 30 s after thirty, 60 s hidden. The server shares one reading between panels that
     ask within 2 s (`doc-readings.ts`), and a write forgets it. One person reads by link at most 60 times a minute.
   - **The page never jumps**: each paragraph keeps its element across readings (`paragraph-keys.ts`) and what stands
     at the top of the view stays there when text comes in above it (`useHeldPlace.ts`, by hand: Safari has no scroll
     anchoring). It scrolls to the excerpt when it opens and when an edit is asked or done, unless the person touched
     the document in the last 10 s; "Ver o trecho" goes there any time.
   - "Desfazer" is the person's own: it shows what goes back (`googleDocUndoPreview`, the card's before and after),
     then `undoGoogleDocEdit` sends the same request `docs_undo` does. Only who could decide the edit's approval
     (`couldDecideApproval`). The agent is not told by itself.
   - Both Composio and native Google Workspace accounts can now open documents in the panel (decision 15).
   - Since decision 11 this reading view only stands in for Google's own editor when it doesn't open, and is the only one where the
     editor isn't offered.

10. **People keep writing while an edit waits and lands.** Before, any change anywhere refused an approved edit.
   - On approval the document is read again and each excerpt of the card found again, whatever changed around it
     (`resolveMoved`): it must still be there word for word and be told apart from any other like it. Then the write is
     planned on that reading and pinned to it (`requiredRevisionId`). If Google says someone wrote in between, it reads
     and plans again, up to seven times in about nine seconds (`writeWhileItMoves`).
   - An excerpt someone changed, removed or repeated: nothing is written (`connector.excerpt_changed`), the card says
     so and the agent reads and proposes again on a new card. The document never standing still:
     `connector.document_moving`, the same way.
   - **The write doesn't wait for that reading.** Each document's last reading is kept for ten minutes (`keepDocReading`,
     at most 40 documents, in memory, erased by a write), and an approved edit or undo is planned on it and sent at once,
     pinned to its revision, while the document is read again beside it. Google accepts it only if nothing changed since,
     so what enters is still what the card showed; refused, the reading that ran beside it plans the next try (made again when the refusal doesn't say why), by
     whichever account opens the document then. Only a
     reading by the very account the call would use is taken. Measured with a stand-in for Google that takes 800 ms to
     read and 800 ms to write: from the approval to the edit in, 1.65 s before and 0.85 s now, and the same 1.65 s as
     before when the document had moved. Ours before the first call out is about 50 ms.
   - Undo finds each piece the edit wrote by its own words and what stood around it (`placesOf`): all of what stood
     near, else its own line, else its words alone when they are long enough to say it. In doubt it refuses.
   - The team's "already done" check (ADR 0064) doesn't hold a call that shows its preview: editing one document
     several times is the work, a person sees each change, and an edit made twice no longer finds its excerpt. It is
     still recorded for the team.
   - **Not `targetRevisionId`**: with it Google merges the write with changes made since, resolving conflicts its own
     way, so what enters could differ from what the person approved, and nobody would be told.

11. **Google's own editor in the panel**, for Docs, Sheets and Slides (`GoogleEditor.tsx`). On a computer's browser the
    panel opens on it: the person writes there as in Google, and what an agent's approved edit writes shows in it by
    itself. The before and after stay on the conversation's card.
   - **Proven by a person** (2026-12-21, Chrome 159 on a Mac, signed in): the three kinds open in another site's frame;
     typing in Slides works; three lines an agent's connection wrote showed in the open document without a reload.
     **Not proven**: typing in Docs and Sheets, Safari, Firefox, and a browser that blocks other sites' cookies.
   - **Where**: a window of 861 px or more, in a browser (`useEditorHere`). Not on a phone nor in the desktop app, where
     nobody saw it work: there Docs keeps the reading view, and Sheets and Slides stay links.
   - **The card shows the whole before and after** (`.rq__preview:has(.rq-diff)`): beside the panel the conversation is
     narrow, and the usual cut of a card's preview at 168 px hid the "after" of what the person approves.
   - **The ways out stay in sight**: "Abrir no Google Docs/Sheets/Slides", and "Ver só o texto" in the account's select
     (Docs, by an account the workspace connected), for when the frame asks to sign in or refuses the file. The editor uses the person's own Google sign-in in that browser, never a connection of the
     workspace, so what they may do in it is what Google lets them do.
   - **Which Google account**: a browser signed in to several opens a link with the first. A select of five places
     (`authuser`, 0 to 4) says which, remembered on that computer per file, else the link's own, else the last one
     chosen (`google-account.ts`). We can't see the accounts' names from outside the frame, hence the numbers.
   - **As wide as the person wants** (2026-12-21): no ceiling in pixels. Dragged, only the conversation's 360 px stop
     it, kept by the grid itself so the sidebar and the window may change under it. "Expandir" lays it over the whole
     conversation by the styles alone and gives it back with the same button or Esc. With the cursor inside Google's
     frame the browser gives Esc to Google: the button is the way then.
   - **One header row and a frame**: the sign-in help is a tip of the account's select, whose last row opens the file
     in Google to sign in; the news that an edit went in is a seal that goes by itself after 8 s, a waiting one stays.
   - **The frame is never reloaded by us**: it stays mounted through edits, approvals, undo, "Expandir", "Alterações" and a visit to
     our reading of the text.
     It loads again when the person changes the account or presses "Carregar o editor de novo", and when the panel
     itself leaves the page: another panel over it (a thread, the search, an agent's page, its tasks) or the window
     crossing the width where panels dock. Google keeps what was typed; the cursor and the scroll start over.
   - **CSP**: `frame-src` gains `https://docs.google.com/document/`, `/spreadsheets/` and `/presentation/`
     (`GOOGLE_EDITORS` in `apps/server/src/app.ts`), never the whole host: a Google Form there would be a way out for
     what a frame holds. A CSP path isn't checked after a redirect, so Google's `/u/1/` and `/a/<domain>/` still open.
     A trip through `accounts.google.com` is blocked (another host), and adding it would not help, since Google refuses
     its sign-in in a frame: the person opens the file in Google once and loads the editor again, which the panel says.
     Checked in Chromium with stand-in hosts, not with Google's.
   - **An edit belongs to its conversation**: a file opened from a link follows only the edits asked in that same
     conversation (`GET /google-docs/{documentId}?channel=`, which the person must be able to read), and `docs_undo`
     refuses, before its card, an edit whose card stood in another one, so a private conversation's edit never shows in
     a group. Told by where the cards stand (`cardChannelId`), not by the runs' rooms: a routine and a consulted agent
     work in a room of their own, and every consultation between two agents shares one.

12. **The agent sees how the page is laid out** (2026-12-21). It read only the text, so a signature it added stood right
    against the last line: Google's documents usually end with an empty line, and text inserted at the end takes it.
   - **`docs_read` says the spacing**: an empty paragraph reads `(empty line)`; a paragraph whose alignment, space
     before or after, or line spacing isn't the document's usual says so in `{…}` (its own settings, else its named
     style's, else the normal text's, as Google inherits them); a `Layout` line gives the usual ones and how the blocks
     are kept apart (empty lines, space, or nothing), and warns of a last empty line. It is made of numbers and our own
     words, so it stands outside `untrustedBlock`.
   - **`docs_edit` sets it**: `alignment`, `space_before` and `space_after` (points, 0 to 144) in `format`, on every
     paragraph the excerpt touches, and in `insert_text`, on the paragraphs it adds (the space before the first, after
     the last), so a block and its spacing are one change on one card. The card says them in words, and undo puts back
     each paragraph's own values, a field it never set going back to inherited. An insertion with no anchor starts a
     paragraph of its own unless its text begins with a space or a line break.
   - **`docs_view` shows the pages**: Google's own PDF of the document (`files.export` on the native connection,
     `GOOGLEDOCS_EXPORT_DOCUMENT_AS_PDF` through Composio), handed to the model as it is, since Claude, GPT and Gemini
     read PDFs: nothing is drawn on our side, nothing is kept in the Drive, and no Google permission is added. A read:
     it never asks. An AI that reads text only is told so, and has the `Layout` line. The limits are the ones of any
     PDF shown to a model (5 MB, 100 pages; Google exports up to 10 MB).
   - Not set by an edit: line spacing, indents, fonts and colours.

13. **"Alterações": what was asked and what was done, action by action** (2026-12-21). Switching between the editor and a
    "Só leitura" tab traded one page for another to see what an agent did. The list opens beside the editor instead (a
    drawer over its edge where the panel is under 820 px), and the frame never leaves its place
    (`GoogleDocChanges.tsx`, `connectors/google-doc-requests.ts`).
   - **Grouped by request**: the person's message that started the run, the agent (its face and name, so a group with
     several tells at a glance whose change it is), the time, and a line per action
     ("Trocou “X” por “Y”") that opens on its text before and after with what stands around it. The states: waiting,
     done, taken back, changed since by someone, not applied.
   - **It lasts**: every edit kept of that document in that conversation (the last 200), not the waiting or the last
     hour's one. An edit's words come from what it kept (`changes`, `inverse`), so they need no reading of the document.
   - **The same privacy**: only edits whose card stood in the conversation beside it, and among them the ones the person
     may see (`approvalsSeen`, the rule of `listApprovals`). An edit with no card (an agent that never asks) is of the
     conversation its run answers in. The request's words show only when they were written in that same conversation.
   - **"Retirar" puts one action back** (`docsOps.putBack` with `only`): its own place found in the document as read
     then, pinned to that reading like any write. `google_doc_edits.settled` keeps which ones are gone; the others'
     `inverse` is told again by what stands around them after the write (`inverseWithout`), so each can still go back,
     in any order. "Desfazer" and `docs_undo` put back only what is left, and the last one gone sets `undone_at`.
   - **Never over anyone's words**: an action whose text someone changed isn't offered "Retirar" and is refused by the
     server (`connector.excerpt_changed`); the others of its request still go back.
   - **Two that touch go back together** (`goingTogether`): nothing stands between them to tell one from the next. The
     list says which before the press, and the server refuses one without the other (`connector.goes_together`).
   - **Who**: who could approve the edit, as "Desfazer"; for an edit with no card, who approves the workspace's actions.

14. **"Refazer" asks for one new version of an action** (2026-12-21). Only the person who could undo it can ask.
    The server checks the card's conversation and reads the tab again through the edit's account. When the original
    text has changed, "Retirar" offers "Refazer". The surviving text on both sides must identify the range unambiguously
    or the request stops. The agent receives the live text, the old before and after, the request from this conversation
    when available, and the person's new instruction.
   - The message starts its own run for the same agent in this conversation. The gateway restricts the run to tool
     discovery and `docs_edit`. Both connectors check the server's selection at preview and execution. One replacement
     at the chosen UTF-16 indexes goes into a single pinned batch. A changed revision requires a fresh request.
     Approval and the document rule work as in decision 4.
   - Only a successful write supersedes the old action. The new change keeps `redoOf`, the old action is settled,
     and "Ver nova alteração" follows the link only when both edits are visible. The new action's undo restores the
     live text it replaced. Neither the form nor the list changes Google's frame.

15. **"Alterar trecho" uses the text the person copies** (2026-12-21). Google owns the cross-origin editor.
    Select a passage there, copy it and press "Alterar trecho". Only that click calls `navigator.clipboard.readText()`.
    If the browser refuses or has no clipboard API, the drawer takes a manual paste.
   - The browser requests a fresh reading (`GET /google-docs/{documentId}/passages`, no-store) and matches locally.
     It normalizes whitespace, list markers at line starts and quotation marks, keeping each character's original UTF-16
     position. It can cross paragraphs, but stops at gaps in Google's indexes and inline objects. The drawer shows
     Google's actual text and its surroundings. Repetitions require an explicit choice. An unsuccessful search
     sends no clipboard text to the server, analytics or storage and opens no agent run.
   - The person chooses an eligible agent here, with the latest visible editor first. Submission sends the account,
     tab, indexes, revision, agent and instruction. The server checks conversation membership and grants again,
     rereads the same account, and takes the excerpt from that reading. A changed revision stops the request.
     The same rules as decision 14 apply through preview, approval and writing. The new action enters "Alterações".
     Both drawers are siblings of the mounted editor. Opening them, choosing and sending leave its URL alone.

16. **Pictures go in from the Drive, after an anchor** (2026-12-21). `docs_edit` takes `insert_image`: a Drive file's id,
    the text it goes `after`, and an optional width in points.
   - The picture takes a line of its own under the anchor's paragraph (inside a list item, a line break; an empty line
     is used as it is). Its card shows it small, at the version pinned when it was asked, with the lines around it.
     Nothing is uploaded, linked or written before the approval.
   - Google fetches a picture from an address. On a server with a public address that is DougBot's signed link, which
     works for 10 minutes; when Google refuses it, the edit fails and says so. On a private server (localhost) Google
     can't reach us: through Composio the file is uploaded and a helper document, named as one that can be deleted,
     stays in the person's Drive. Never on a public server.
   - The edit keeps the picture's `objectId` from the batch's answer, or reads it from the document. Undo and "Retirar"
     find it by that id only, and leave the line above with the style it has by then. When the anchor's words stand only
     somewhere else on approval, it is proposed again. It has no "Refazer": another picture is asked for in the conversation. A text edit whose
     excerpt holds a picture is refused.
   - `GET /approvals/{id}/google-doc/pictures/{artifactId}` serves the light copy to who may see that approval.

17. **One card per round, one queue per document** (2026-12-21). Several agents may change one document at once.
   - The first edit asked opens the card. While something on it waits, an edit of the same document asked in the same
     conversation (and thread) and decided by the same people joins it, whichever agent asks. A lock on the
     document, taken before any other of that transaction and in one order, makes two asking at once share one card and
     never wait on each other. Once nothing waits, the next edit opens another. This is the one exception to one
     card per run (`doug-0152`).
   - Each row says whose it is, its text before and after or its picture, and has its own "Aprovar", "Recusar",
     "Ver no documento" and "Desfazer". "Aprovar tudo" sends the ids on the card at the click. Refusing one never
     stops another, also of the same run (`notRunAfter` leaves these edits out), and rows never fold into one line.
   - Writes to one document run one at a time in the server's process, whatever conversation they come from; the pin on
     `requiredRevisionId` still decides between processes. What our own edits changed around an excerpt doesn't count as
     someone moving it. An excerpt someone else changed is written over by nobody: the others go in and the agent
     proposes that one again, on the same card while it still waits.
   - A newer edit of an agent takes the place of its older waiting one only when it covers the same excerpt, with
     the same text on both sides of it as the card shows; in doubt both wait. Before, any second edit canceled the
     first, even elsewhere in the document.
   - The panel marks what every edit of the card changes or wrote, with the agent's name, and "Alterações" lists all
     agents' actions. Both hold only what was asked in that conversation: an edit asked in private still waits its turn
     in the same queue, and nothing of it shows in a group.

## Evaluated, not implemented

- **Google comments.** Native `drive` and `drive.file` (for files in its grant) allow
  [comments.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/comments/list).
  [Composio's default Docs grant](https://docs.composio.dev/toolkits/googledocs) includes Drive, though the comment
  actions are on our separate Drive preset. Our native query would need to request
  [quotedFileContent.value](https://developers.google.com/workspace/drive/api/reference/rest/v3/comments).
  The Docs API has no request to create a native anchored comment. The Drive API accepts an anchor,
  but [Workspace editors treat API-created anchors as unanchored](https://developers.google.com/workspace/drive/api/guides/manage-comments).
  A quote does not identify a unique occurrence, and [collaborators see the comment](https://support.google.com/docs/answer/65129?hl=en).
- **Editor add-on.** [DocumentApp.getActiveDocument().getSelection()](https://developers.google.com/apps-script/reference/document/document#getSelection())
  can read the user's active selection from inside Docs. An [Editor add-on needs installation and authorization](https://developers.google.com/workspace/add-ons/concepts/editor-auth-lifecycle).
  Google documents [sidebars inside the editor](https://developers.google.com/apps-script/guides/dialogs). Whether one
  appears in our cross-origin embed is undocumented and unverified.
- **Pointing without altering content.** A [cross-origin parent](https://developer.mozilla.org/en-US/docs/Web/Security/Same-origin_policy)
  cannot inspect the selection, paint a highlight at text coordinates or scroll the editor's inner document.
  [Heading and bookmark links](https://developers.google.com/workspace/docs/api/how-tos/tabs) need an existing target.
  In a Chromium test, [changing only the fragment](https://html.spec.whatwg.org/multipage/browsing-the-web.html#navigate)
  preserved the iframe page. Changing the tab via the URL reloaded it. We cannot check Google's live URL
  or use a fragment to jump to an arbitrary selection, so the panel leaves the iframe URL unchanged.

**Recommendation.** Keep selection by explicit copy and show the highlight in DougBot's drawer or reading view.
This keeps the indication private to the reader and leaves Google's editor, cursor and scroll in place.

## Consequences

- On the native connection only, the Docs API must be enabled in the Google Cloud project of
  `CONNECTOR_GOOGLE_CLIENT_ID`. Through Composio nothing is set up on our side.
- Not confirmed against Composio's live API in the tests (no key): the exact wording of Composio's error text for a
  Google refusal (the parser looks for the status and Google's JSON in it, and for "revision" on a write), and
  whether `data` is the document itself or wraps it (both are read). Checked by hand on 2026-12-20:
  `GOOGLEDOCS_GET_DOCUMENT_BY_ID` with `includeTabsContent` gives the document itself with `revisionId` and `tabs`.
- A connection with only `drive.file` reaches only the documents DougBot created or was given.
- Not here yet: the phone app's card with the excerpt around each change or the picture (it says whose each change is
  and what it is in one line) and its panel,
  and agents' edits by excerpt in Sheets (people edit those in the panel). Slides: doug-0234.
- The queue is per process: with several server processes two writes may start together, and the pin refuses the later
  one, which reads again and retries.
- An edit written before `near` existed is undone after the document moved only when its text is long and unique.
- Two people on Docs links of the same document read it once every 2 s at most, but each open document still spends
  the installation's Composio allowance while it is open.
