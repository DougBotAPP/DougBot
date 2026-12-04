# doug-0123: Connectors complete, and used before the browser

Status: accepted (2026-12-03) · This instance's own · Builds on ADR 0038, ADR 0107 and
docs/adr/doug-0074-connector-before-browser-and-own-connectors.md

## Context

Asked to email five PDFs, the Doug, with a Gmail mailbox connected, opened webmail in its browser, then sent them
through another service. Three causes: the mailbox tools could not attach a file; the "connector first" answer didn't
know that `mail.google.com` is a mailbox (it only knew the Google Workspace connector) and was said once in seven days;
and a CLI session saw the mailbox tools only behind its tool search. Reading the last weeks' tool results showed the
same kind of hole in other connectors: no way to send a file into any service through Composio, short action lists,
the "All Mail" folder refusing every message, expired Instagram sign-ins shown as working.

## Decision

1. **Files go out.** `driveFileFor` (`packages/engine/src/drive-file.ts`) reads a Drive file as the agent. A mailbox's
   `send`, `reply` and `draft` take `attachments` (Drive ids, 18 MB together), on every way in (Composio, Gmail's own
   API, IMAP); the approval card names the files. Every Composio input marked `file_uploadable` is shown to the agent as
   a Drive file's id (`fileInputs`) and stored at Composio when the call runs (`withStoredFiles`,
   `ComposioClient.uploadFile`; through the relay, `/files/upload` gives the link and the bytes go straight there).
2. **Longer action lists** for the services that had holes: files in and out, comments, search, editing. Every action
   exists at its pinned version. Sends and deletes still ask a person by the same rules. A connection made before an
   action was offered takes it at our own rules' level (`takeNewActions`); what someone turned off stays off.
3. **The connector before the browser, mailboxes included**: Gmail, Outlook and iCloud's sites lead to the mailbox; a
   service whose tools the agent already has is said in every run, as what to use at once, for `web_task` and the
   person's browser too. Opening the page again still opens it.
4. **In hand**: a CLI session lists each mailbox's search, read, send and reply directly; `FOLLOW_THROUGH` says it.
5. `use_tool` takes the name under `name` too, "All Mail" picked as a folder means every folder, `mail_*_search` takes
   `query`, and Instagram's expired sign-in (code 190) marks the connection to reconnect.

## Consequences

- An agent with write access to a connection gets its new write actions without a review.
- A file goes through the server's memory whole (256 MB at most).
- Uploads through the relay need a relay with `/files/upload`.

## Addendum (2026-12-03): servers by address

Every connection outside Composio was opened and read live. What was found, and what changed:

1. **Files out.** `drive:<artifact id>` where a tool asks for a file's URL becomes a signed link good for a day
   (`withFileLinks` in `connectors/mcp-files.ts`, `connectorMediaLinks`), only for a file the agent may read; whoever
   holds the link opens that one file until then.
2. **Files in.** A picture, audio or embedded file in an answer was the word `[image]`; it is kept in the Drive as
   untrusted content (`keepMcpFiles`), the same one once per run. An answer whose text isn't text no longer fails.
3. **New tools of a listed service** (`presetForServer`) come in: a reading one free, any other asking a person. A
   server added by its address still waits for a review.
4. **Brought before its review**: a connection carried from a workspace whose tools weren't reviewed yet takes the
   levels a person chose there since (`levelsFromSource`).
5. **Calls slightly off** are put right before any check or approval (`tools/repair-input.ts`): `file_id` for `fileId`,
   a number for an id, wrapped arguments. Only when that alone makes the call valid; nothing is guessed. A time without
   the offset its field asks for takes the call's own `timezone`.
6. Cloudflare's several accounts are named in its tools; a Frame.io account with no Adobe ID shows as to reconnect.
