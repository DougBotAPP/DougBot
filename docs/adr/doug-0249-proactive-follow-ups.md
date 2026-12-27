# doug-0249 · Private follow-ups from connected sources

2026-12-26. Extends doug-0239 and doug-0248.

## Decision

Use the existing scheduled checks to recognize commitments locally. The first
check after an upgrade looks back seven days for future appointments in the
latest 50 messages per mailbox. Up to eight likely confirmations get a full
read per pass, including small calendar invitations. Only new messages enter
the normal inbox digest. The same code runs for new and existing schedules.
A disabled, declined or deleted schedule stays that way.

The agent needs explicit mailbox read access or the corresponding native Gmail
permissions. A timed reminder requires the person's own readable account.
The automatic path calls no model and does not create calendar entries, respond
to senders or invoke arbitrary MCP tools. GitHub deliveries and existing MCP
subscriptions contribute facts only after their normal checks. Local notices
use templates and recheck access. Each can be claimed once across agents.
Group up to three new notices per private message. The default allows eight
unscheduled interruptions per day. Saved limits and quiet periods still apply.

Store future times and minimal references in PostgreSQL so a server restart
does not lose an appointment. The minute worker leases due rows and checks
the original, recent changes and permission again before posting to the DM.
For reply deadlines it checks sent mail too. The normal notification pipeline
handles devices and push preferences. Exam preparation stays out of push
previews. Event times expire the rows and workspace reset removes them.

An ambiguous time can prompt a question. Only a clear time creates a reminder.
Provider limits, unavailable mailboxes and changes without a matching sender,
thread, reference or previous time can leave a reminder missing or stale.
