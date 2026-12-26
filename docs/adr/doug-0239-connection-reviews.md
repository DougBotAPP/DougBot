# doug-0239 · Private reviews when an account becomes readable

Accepted 2026-12-26. Extends ADR 0242, 9005 and doug-0226.

## Decision

Connecting an account should give its owner a useful first summary. The ordinary connect offer
keeps its choice of reader and schedule. A readable app without a preset gets a daily review.
One agent owns each account's review so ten eligible agents do not read and report it ten times.
The agent assigned to the WhatsApp number or already watching a source takes precedence when
the client did not choose a reader.

Store the account ID on the private routine. Commit its first slot and outbox job together under
an account lock. A paged worker picks up WhatsApp history, late grants and connections finished
without the client, giving the interactive offer a head start. Personal apps require their owner to
confirm the connect offer. It considers new connections
and recently active members. It respects declined offers, paused or removed reviews and legacy
connect templates. An explicit choice can replace a declined offer.

## Authority and delivery

The tool gateway restricts the run to the assigned account's reads and a private handoff.
A successful read must precede the report. Suggested tasks, channels, drafts and workflows
use existing approval cards. Recheck access before delivery and again for deferred material.
Scheduled reports use the person's existing interruption budget and digest. An explicit start
from the connect dialog is a requested response. Later quiet passes need no message.

Doug greets the person in the first local morning ronda and groups the overnight decisions,
today's priorities and the next step. This reuses the existing daily opening and its audience,
meeting checks and source restrictions.
