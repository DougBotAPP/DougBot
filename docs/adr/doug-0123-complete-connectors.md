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
