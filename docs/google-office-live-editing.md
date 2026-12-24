# Editing Google Docs and Slides by passage, from the DougBot panel

## Why

Until now an agent changed a Google Doc through Composio actions that write straight into it
(`GOOGLEDOCS_INSERT_TEXT_ACTION`, `REPLACE_ALL_TEXT`, `UPDATE_DOCUMENT_SECTION_MARKDOWN`, `DELETE_CONTENT_RANGE` and
others). Only `UPDATE_DOCUMENT_MARKDOWN`, which rewrites the document from Markdown, asked before running. None of them
shows the person the passage before and after, and none records the change so it can be undone one by one. This
change lets an agent edit a **passage** of a Google Doc or a Google Slides presentation, shows the before and after on
the approval card, and keeps every edit so it can be undone one by one. Google Docs, Sheets and Slides also open
inside the conversation's side panel.

## What is in it

| | Docs | Slides | Sheets |
|---|---|---|---|
| Open in the side panel, one tab per file | yes | yes | yes |
| The agent edits a passage, with a preview on the approval card | yes | yes | no |
| "Alterações" list, undo one change at a time | yes | yes | no |
| "Always approve in this file" (a rule per file; for Sheets also per Google account) | yes | yes | yes |
| Google's own editor embedded in the panel | yes | yes | yes |

**Sheets are narrower than Docs and Slides.** An agent still changes a spreadsheet through the existing Google Sheets
connector actions (values, formatting, rows, sheets). What is new for Sheets is the per-file, per-account "always
approve" rule for those actions and the embedded editor. There is no edit by passage, no preview and no undo for Sheets
yet (see `docs/adr/doug-0233-google-docs-edits.md`, "Not here yet").

Details of the design are in `docs/adr/doug-0233-google-docs-edits.md` (Docs) and
`docs/adr/doug-0234-google-slides-edits.md` (Slides).

## How it looks to a person

1. Paste a link to a Doc, Sheet or presentation in the conversation, or open one from the panel. The file opens beside
   the conversation and the next message carries it, so the agent works on the right file even without the link.
2. Ask for a small change, for example "replace `draft` with `final version` in the second paragraph".
3. The approval card shows the passage before and after. Approve once, always for that agent in that file, or turn on
   **Always approve in this file** in the panel.
4. The change shows in the panel and in the **Alterações** list, where each change can be undone on its own.

"Always approve" on a card is that agent's alone, and in a presentation it still asks to take something out or to bring a
picture from the internet. An agent set to "Never ask" edits without a card, and its edits can be undone too.

The panel's "always approve" rule, an administrator's, belongs to one file (its kind and document ID, in the workspace), covers the agents that already
have editing access to it, across tabs and connections, and includes images and deletions. It grants no new access.
For Sheets the rule is also scoped to the connection and the connected Google account. Workspace approval requirements
and an agent's "always ask" setting still apply. It is switched off with **Voltar a pedir aprovação**.

![DougBot with a Google Doc open beside the conversation: the agent's replies on the left, the document with Alterar trecho, Alterações and Aprovar sempre neste arquivo on the right](images/google-office-preview.jpg)

## What leaves the Google Docs connector

To make `docs_edit` the way to change the text of an existing document, this removes five actions from the Google Docs
preset: `INSERT_TEXT_ACTION`, `REPLACE_ALL_TEXT`, `UPDATE_DOCUMENT_SECTION_MARKDOWN`,
`INSERT_INLINE_IMAGE` and `DELETE_CONTENT_RANGE`.

- **Replaced by `docs_edit`:** inserting, replacing and deleting text, formatting, and inserting a picture, each with a
  preview and undo. Changing the text inside an existing table cell also works.
- **Kept, but not as an edit by passage:** creating a table (already filled) and creating a tab in an existing
  document (`CREATE_AND_POPULATE_TABLE`, `CREATE_TAB`). `docs_edit` has no operation for either, so these two stay in
  the preset and **ask before they write**. Their card says which connection and action, and lists the call's arguments (the
  document's id, the tab's title or the table's content); it does **not** show a before and after, and the change is
  **not** in "Alterações", so it **cannot be undone from DougBot** (it can in Google's own version history).
  "Always approve in this file" does not apply to them: every call asks, unless a person pressed the card's ordinary
  "Always approve", which keeps the action by its name for that agent and holds for any document.
- **Kept as it was:** rewriting a whole document from Markdown (`UPDATE_DOCUMENT_MARKDOWN`), which asks first, with no
  before and after and no undo.
- **Still there:** search, read, create a document (also from Markdown), copy, export as PDF and upload a Drive file.
- **Existing connections and routines:** the actions a connection offers come from the preset each time its tools are
  listed, so nothing needs to be reconnected, and the grants a connection already has carry over to `docs_edit`. A
  routine or saved instruction that calls one of the removed actions gets "Unknown tool" when it runs. Nothing rewrites
  it.

## Limits

- Google's embedded editor opens only in a desktop browser with a window at least 861 px wide. It does not open on a
  phone or in the desktop app: there Docs keeps the reading view, and Sheets and Slides stay links.
- It was seen working only in Chrome on a Mac. Typing in Docs and Sheets inside the panel, Safari, Firefox and browsers
  that block other sites' cookies are **not tested**.
- The embedded editor uses the person's own Google sign-in in that browser, never the workspace's connection.
- Slides: what a deleted slide held cannot be made again.

## What was tested

- **Simulated Google** (fixtures for Google's and Composio's answers, no network): the engine and web tests added here,
  covering reading, edit by passage, preview, undo, per-file rules and the panel's tabs.
- **Real Google, seen by a person** in Chrome on a Mac, signed in, on a test server: the embedded editor opens for Docs,
  Sheets and Slides; typing in Slides works; three lines written by an agent's Docs connection appeared in the open
  document without a reload.
- **Not tested against real Google**: edits to Slides by an agent, agent edits to Sheets, creating a table and a tab by an agent with this preset, and the exact wording of
  Google's refusals as Composio relays them.
- Visual checks of the new screens were made at 1440 px and 390 px.
