# doug-0248 · Scheduled checks run locally by default

Accepted 2026-12-26. Amends ADR 9004, 9005, doug-0089 and doug-0239.

## Decision

A schedule or a saved model does not authorize spending. The first check of the day used to
start a model turn even on a quiet day. Its automatic report could start a second turn on
a different plan. Either turn could wait for quota and resume without a new message.

The server now uses its existing TypeScript readers, ranking and private cards for scheduled
checks. It completes the slot without a judge, agent or report turn. Generated notices and
internal routine briefs stay out of vector indexing, including backfills. A quiet opening
still advances the daily cursor. No new runtime or data migration is needed.

An explicit model choice stores `scheduledAi` on that person's routine. Existing rows without
this choice use local checks. A manual run permits one AI execution. The connection offer
starts off and sends `reviewAi` only when selected. The sweep reads mail and WhatsApp through
scoped readers. Generic tools and databases require an explicit choice. Resumed work rechecks
the current authorization, including the separate turn for an automatic report.

Usage readings are ordered per provider by observation time, including on reconnect. A model
group's quota stays separate from the account summary. Report turns count as routine use.
