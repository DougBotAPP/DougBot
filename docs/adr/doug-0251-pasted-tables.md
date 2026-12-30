# Exact answers from pasted tables

A model can copy a column incorrectly or return a program when the person wants a number.
For a single, fully specified question in a direct message, the server can calculate a result
using decimal arithmetic. The existing run owns delivery, cancellation, limits and the audit step.
The calculation has no access to history, tools or other messages.

An agent with a role or standing instructions still answers for itself. Its turn receives the
calculated value as evidence and drops that hint on a correction. Unrecognized or ambiguous
requests keep the normal conversation. The resend identifier from the apps carries no evidence.

Before posting a local answer the transaction also checks for workspace context, active rules, preferences,
pinned memories and strategies in the workspace. If any exist, normal context loading
determines which guidance applies and who may read it. The calculator supplies the result
only as a hint. This conservative check may defer even an unrelated calculation to the model.

An instruction in the conversation can apply before it becomes a saved rule. When
checking the source, read the person's own earlier top-level requests in the same
session, including reopened stretches. Allow a sequence of fully specified lookups
and calculations. If a different request appears or the context limit is reached,
let the agent interpret the conversation. For these standalone requests only the current message supplies operands.

## 2026-12-29 · A single field in pasted JSON

The same delivery checks allow a person to ask for a single numeric field, date,
short uppercase code, boolean or explicit null from one complete, fenced JSON
object. Preserve leading zeros in strings and copy
numeric tokens from the parser's source when available. Reject duplicate keys,
including case collisions, before accepting a value. Escaped input, sensitive
field names and free text require ordinary handling. No arbitrary
JSON content is placed in the system prompt. The audit step distinguishes a copied
field from a calculation. A missing key never produces a local null.

An explicit path can name up to three fields. To count exact matches in a list,
require a short string code at the same path in every record and defer
ambiguous casing to the model. Tables allow a range
and explicit subtraction of the first value from the last in pasted order.

A Portuguese qualifier can specify a direct child object or identify one
record in a flat list by name. Check all rows for conflicting names after
case and accent folding and optional omission of a legal suffix. Require
a consistent name column and a single value column in every row.
A requested digit count is a constraint on the source, never permission to
pad or truncate. Keep names and free text out of local replies. A sensitive column name disqualifies the entire pasted table, including calculations on other columns.

## Delivery

A local number, code or date completes the request. The media worker skips
these replies before queuing a judgment, even if a calculation took zero
milliseconds. Publish the committed message through the normal delivery
path. Use the terminal run row to close work and check both inboxes.
Only active runs accept new queued messages, so an empty terminal inbox
needs no second lock. The regular jobs still index the message and notify
the recipient.

## Repeated calculations

Re-read every previous request in the same session and check its metadata.
For 30 seconds the worker can remember that a specific body parsed as a
standalone request. Store its digest by workspace and message, bounded to
4,000 entries. Any edit requires another parse. Every new question still
runs the calculation against its own input. No result or permission is
cached here.

Check for common instructions when locking the run, alongside saved rules.
If the workspace has instructions and this agent uses them, discard the
local prompt cache entry before normal context loading. This also covers
an invalidation that another process missed.

## Numeric fields in record arrays

A calculation can name a single field in a fenced JSON array. Use the same
member validation as field extraction and require the exact spelling of the
requested key in every row. Reject missing cells, nested objects, padded
codes, ambiguous separators and exponents. Parse the source decimal text
before any floating point conversion can affect the answer. A dot in the
input is independent of the output language. Use the table calculator for
rounding, delivery, the audit entry and the numeric hint for guided turns.

## Tool history on local replies

Use the same zero-step work summary as an ordinary tool-free reply. Only
write it for a first turn with no browser profile and no recorded tool
calls or results. Check the trail in the statement that locks the run.
This lets delivery skip both searches for tool refusals while preserving
earlier refusals on requeued runs. The message and continuation steps
remain on the audit trail.

## Explicit references to the same table

An explicit same-table question can refer to an earlier numeric table in
the same direct message. Read the session boundary afresh in the run
transaction. The entire session through this question must fit the
context window. Require one pasted table as the first request and an
uninterrupted series of plain questions from the same person paired with
local table replies by this agent. Check the original calculation and
each reply's stretch. An edit, deletion, relay, thread, second table,
missing reply or ambiguous reference requires normal context loading.

Only the original table supplies operands. Apply the same parser to
the new request and those rows. This path does not cache operands,
reuse a previous answer or supply a history-derived prompt hint.
Standing guidance, an agent role and a tool trail still take priority.
