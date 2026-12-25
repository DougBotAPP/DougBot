# doug-0131: editing an outbound message before approving it

Status: accepted (2026-12-03). This instance's own; extends ADR 0015.

## Context

A person reading an approval card for an email or a message could only approve its words or refuse them. Changing one
sentence meant refusing, writing why and waiting for the agent to ask again, which spends another model turn and
another wait. Several messages on one card also read as a long wall of rows.

## Decision

The person approving an outbound message may change its words first. The server alone says what can change, per call,
in `ApprovalView.editableDraft` (`approval-drafts.ts`). It is set only on a waiting request, in a view of someone who
may decide it.

| Call | What can change |
| --- | --- |
| A mailbox's `send` and `draft` | text, subject, Bcc, From |
| A mailbox's `reply` and `forward` | text, Bcc, From |
| `whatsapp_send` | the text (a file's caption) |
| A connected app's tool that sends, answers, posts or drafts a message | the text, and the subject when the call has one |

- **Never a recipient or the call.** `to`, `cc`, a chat, a channel, a phone, a number, a reply target, an account, the
  tool, its scope and its connection can't be named in `edits`: any key the draft doesn't offer refuses the whole
  approval (400 `approval.field_not_editable`). Bcc is the one address list, on our own mailboxes only: each address
  must be valid and, for a send, inside the agent's allowed recipients.
- **From** is offered only where the mailbox has more than one address the agent may use (its aliases, ADR 0038). An
  agent pinned to one address gets no choice. Our mailboxes add no signature, so there is none to remove.
- **Which connected tools** count is decided by the tool's own name (`isOutboundMessageTool`): it must say it sends,
  replies, forwards, publishes, drafts or creates a message or post, and name nothing else it might do (delete, edit,
  pay, merge, deploy, release, run, query, request, proxy, terminal input and the rest, in the singular or plural). A
  connected server's tool is read by its own name: one whose exposed name was cut at 64 characters, with the whole name
  not kept, is never editable. Its text must be under exactly one of `text`, `body`,
  `message` or `content`, with no HTML, blocks or markdown form beside it that would be sent instead. A tool that runs
  another by name (`{ name, arguments }`) is read by the inner name, and only its `arguments` change. Composio's
  executor of several actions, its proxy and its sandbox are never editable, nor is a mission's request.
- **Limits** are the call's own: a mailbox tool's, WhatsApp's, a native connector's input schema or the pinned schema
  of a connected server.
- **`approve` takes `edits`** and nothing else does: with a refusal they are 400 `approval.edits_on_refuse`, and
  deciding several at once carries none (sent there, they refuse the whole request). Under the approval's row lock,
  the edits are checked against the draft, written into the stored params, the card's title and detail are written
  again and `actionHash` is recomputed over the new params. `runApproved` then runs exactly what the person approved,
  after the same checks of scope and arguments as any approved call (ADR 0015).
- **The record** is the audit log: `approval.approved` lists the changed fields (`edited`), never their words. The
  Operator API reads no details of it.
- **The agent is told.** The result it reads starts with what the person changed and the values that went out. An
  action approved ahead (`schedule_action`) says the same, and that only `run_approved_action` sends their version.
- No new column or table.

A card that offers "Editar" keeps on its face what the message's words don't say: where a connected app's one goes
(the channel, the chat) and that a WhatsApp send carries a file.

In the web app, "Editar" under the message opens its fields on the card, and "Cancelar edição" drops what was typed.
What is typed is kept in memory by request (`approvalDrafts`), so every button that approves it sends the words on
screen; "Aprovar tudo" approves the edited ones one by one, in the card's order, then the rest together. Two or more
editable messages on one card are stepped through one at a time. The phone app shows these requests as before.

## Consequences

- A connected tool whose name or shape isn't recognised stays as it was: approve or refuse. Widening the rule is a
  change to this list.
- A tool that only comments (`add_issue_comment`) is not editable.
- An edit made to an action approved ahead changes its hash: a routine's run that calls the tool with the agent's own
  text asks a person again.

## Addendum, 2026-12-20: an email from any app shows as an email, with its files

Only a workspace mailbox's request carried `email`. One sent by a connected app (a server by address such as Resend,
Gmail through Composio) showed as a run of text, with its subject, recipients and attachments left out, so a person
could not see whether the file was on it.

- `connectorEmail` (`packages/engine/src/connector-email.ts`) reads the email from the call itself: a tool that sends,
  answers or drafts a message (`isOutboundMessageTool`), every recipient an address, and a subject or a mail tool's
  name. The words are the HTML's when there is one, since that is what the recipient reads. Anything else stays as it
  was.
- `ApprovalEmail.files` says each file's name, type, size and Drive id. A call that names a file only by the id its
  service gave it is looked up in the same run's earlier answers **from that same connection**. Another tool's words
  never name a file, and an answer that could name two names neither. The old `attachments` (names) stays for older
  phone builds.
- The apps say when the words speak of an attachment and no file goes (`missesFile`), before anyone approves. It is a
  line, never a refusal.
- Nothing about what runs changed: the stored params and `actionHash` are the same. No new column or table.
