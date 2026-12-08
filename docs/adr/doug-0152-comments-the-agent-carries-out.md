# doug-0152: Comments on a live file that the agent carries out

Status: accepted, 2026-12-08. This instance's own. Extends ADR 0199 (a live file's conversation) and ADR 0200
(documents).

## Context

A live file's conversation (ADR 0199) already takes a message that points at what its writer selected
(`meta.liveRef`), and "Pedir ao Atlas" opens it with the agent's @ in the composer. What people expect from a report,
a memo or a plan is shorter: select the words, leave a comment the way they would in a shared document, and have the
agent make the change in place. The comment should stay visible on the words until the change is there, and say who
made it once it is.

## Decision

**A comment is a message of the file's conversation with `meta.comment`.** `postPersonMessage` takes `comment: true`
beside `liveRef` (400 `message.comment` without one) and stores `meta.comment = { state: "open" }`. Nothing else
changes: it is a chat message, so the mention, the run, receipts, notices and the thread screens are the chat's. The
apps address it to the file's agent (`@handle` in its body), as "Pedir ao Atlas" does.

**The agent reads it as a request on the file.** Under an open comment's `liveRefLine` the run reads
`fileCommentLine` (`packages/engine/src/live/comments.ts`): make the change it asks for in the file with the file's edit
tool, then say in one line what changed, or why it couldn't.

**The run that changed the file closes it.** When a run in a file's conversation ends `done`, `settleRunComments`
(called from `finished` in `executor.ts`) looks at the open comments it was woken by or read on the way, and closes
them when the run has a successful `tool_result` of an edit tool of the file's kind (`edit_document`,
`edit_spreadsheet`, `edit_presentation`, `edit_canvas` or `generate_image` on a canvas): `{ state: "done", doneAt,
doneBy: { type: "agent", id } }`. A run that only talked leaves it open, so "done" always means the file changed. This
is decided in code from the run's steps, never by a model's word.

**People resolve and reopen.** `PUT /api/app/organizations/{orgId}/messages/{messageId}/comment` `{ state }`
(`setFileComment`): whoever may write in that conversation, which is whoever reads the file (ADR 0199 §2); 404
`comment.not_found` for any other message or a reader who doesn't read the file. Every change is the channel event
`message.comment` with the comment's whole state; the apps replace it in their cached lists (`cacheMessageComment`).

**On the web.** A document's selection bubble gets "Comentar" beside "Pedir ao Atlas": a small glass card over the
selection with the agent's face ("Atlas faz a mudança"), the words, Cancelar and Enviar (`CommentBox` in
`apps/web/src/components/live/document/Comments.tsx`; Enter sends). The words of every open comment are marked in the
text (`commentMarks` in `document/plugins.ts`, found by block and quote as a message's line is), and a click on them
opens the comment in the conversation (`?m=`). In the conversation, a comment shows "Comentário aberto" or "Feito por
Atlas" under its line about the file, with Resolver or Reabrir (`FileCommentMark` in `TalkBits.tsx`).

## Consequences

- No new table or column: the state lives in the message's `meta`, written with `jsonb_set` guarded by the state it
  expects, so a run and a person closing it at once write it once.
- Spreadsheets, presentations and canvases take comments through the same field and are closed by the same rule; only
  documents mark their words and offer "Comentar" on the web for now. The phone shows the state through the same
  event and can take the same composer path later.
- A comment the agent can't carry out stays open and says why in the conversation, which is where people look next.
