# doug-0132: MCP connectors recover mid-turn, and one bad schema costs one tool

Status: accepted (2026-12-03). This instance's own; amends ADR 0016.

## Context

A connected MCP server could derail a reply in three ways. A session that expired or a connection that dropped
failed the call outright. A listing that failed, or came back empty while a bridge was still coming up, hid every
tool of the connection for a full minute, and a call of one of them answered "Unknown tool". And the MCP SDK checks a
whole `tools/list` page at once, so one tool with a schema it couldn't take removed all the others; a schema that
named itself could also fail the provider or the CLI bridge for the whole turn.

## Decision

### Sessions (`connectors/mcp-recovery.ts`)

Every call already opens its own session. A failure is read by kind, and at most one more try goes on a fresh one,
reusing the headers of the first (a token is never renewed twice for it):

| Failure | Listing | Call that only reads | Any other call |
|---|---|---|---|
| Refused credentials (401, 403) | never | never | never |
| Opening the session: unreachable, dropped, 5xx, session gone | again | again | again |
| After the call left: session gone (404, or a 400 that says so), nothing reached the server (refused, DNS, EPIPE) | again | again | again |
| After the call left: connection dropped (reset, closed) | again | again | never |
| After the call left: 502, 503, 504 | again | again | never |
| Timeout | never | never | never |

A connection that drops after a request left says nothing about whether the server ran it, so a write is never sent
again: its error says to check before repeating it. "Only reads" is our own level (a catalog `.read` scope that isn't
sensitive; a server by address at the `read` level without a destructive hint). Composio's executions are never sent
again; its listings are, when it says they may work later.

A call's answer may come as an event stream (the MCP SDK's own default). When one ends or breaks before the answer,
and none of its events can be resumed from, the call fails at once as a dropped connection: the SDK alone only reports
it and leaves the request waiting its whole minute, to end as a timeout.

Only an error that says the request never left counts as such: an answer that arrived and couldn't be read never does,
whatever it quotes, nor does a socket that failed while the answer was awaited ("read EHOSTUNREACH").

A failed call's error opens with the likely cause in our own words (rejected credentials, expired session,
unreachable server, dropped connection, HTTP status, timeout), after the sign-in's own note of it, and carries
nothing the server said beyond what was already masked. The Tool Gateway puts those words outside the block that
marks the server's own as outside text, so the advice to check a write reads as ours.

### Listings

- An empty listing is asked for once more at once, within the same deadline, unless an empty one is already believed
  (the next listing of it asks once).
- A refresh that fails or comes back empty keeps the last list that had tools, for at most ten minutes after it was
  read (unchanged bound: a server's tool changes reach the pins check by then).
- With nothing to serve, a failed or empty listing is believed for 5 s, then 15 s, 45 s and 60 s for each miss in a
  row. One that will say the same again (refused credentials, a wrong address) is believed the full minute.
- A call that names a tool of such a connection has it listed once more, whatever is left of that time (but for one
  that just ran out of time: that wait isn't had twice in a row), and goes on in
  the same turn (`ToolSource.reload`, read by the Tool Gateway; an approved action looks the same way before it is
  called unavailable). Still missing, the agent is told why, for a connection it holds something of.
- Concurrent readers of one connection share one listing.
- An admin's refresh of a server by address asks again before an empty answer removes its tools.

### Schemas (`connectors/tool-schema.ts`)

- The `tools/list` page is read loosely and each tool by itself.
- A schema that can't describe a tool's arguments (not an object, another root type, `properties` that aren't an
  object, nested past 128 levels, longer than a million characters) skips that tool alone, with a warning that names
  it.
- A mistake inside a schema that a provider would refuse the request for becomes "anything" there.
- A ref or a union at the root, and any ref in a circle or to nowhere, is rewritten without refs (`inlineRefs`:
  cycles become `{}`; the work, and the text refs copy, are bounded however refs multiply: many refs to one long
  definition would otherwise write hundreds of megabytes). Every other schema goes as the server sent it.
- Pins (ADR 0117) still fingerprint what the server sent.

### The computer's bridge

The `agentes` MCP process belongs to the coding CLI, which starts it; nothing of ours restarts it. When the runner's
daemon refused its request (stopped or restarting) it tries once more after 1.5 s; when the daemon closed after taking
it, only a read is sent again. The daemon's own resend rules to the server are unchanged.

## Consequences

- A server that truly has no tools is listed twice the first time, then once each time it is asked, at most once a
  minute after the first few.
- A server that hangs holds up to two run starts more than before in its first minute; then once a minute, as before.
- A write cut off mid-call is left to the agent and the person to check, by design.
- A server that removes all its tools is seen after at most ten minutes.

## Addendum 2026-12-15: an app's tools come in, and stay

**Context.** Apps connected and allowed still had no tools in some runs (issues #685 and #686), each time for a cause on
this side of the connection.

**Decision.**

- **A failed refresh keeps the last good list for an hour** (`SERVE_STALE_MS`), as long as that list is served while
  nothing fails; it was dropped at ten minutes. A refused sign-in or a wrong address drops it at once, and an empty
  answer still does at ten minutes.
- **A first listing waits 15 s** (`FIRST_LIST_TIMEOUT_MS`; 8 s after that), a refresh behind a run four times as long,
  and a listing that ends after its run stopped waiting is kept for the next one.
- **Composio's listing has an end** (20 s, and 30 s for any read of its API): one that hung was awaited by every run
  until the server restarted. An action is never cut: it may have run.
- **A listed service's tools come in whatever its first sync did.** A connection whose tools were never read, never
  decided or marked removed gets them on the next listing. A server by address still waits for an admin, and what
  someone turned off stays off.
- **A token refused before its time is renewed once**, under the same lease as any renewal, before the connection is
  marked to reconnect. A wrong client of this server's own never marks a person's connection.
- **Servers as they are**: the older HTTP+SSE transport, `nextCursor: null`, a cursor that repeats, `null` for `type` or
  `properties`, an empty `enum`; a union at the root keeps every variant's fields, and `nullable` is honored.
- **Names**: two tools that come out with one name are told apart (doug-0068, addendum 2026-12-15 (2)); `-` and `_` are the
  same in a connection's prefix; a call of the second account's tool never lists the first one again.

**Consequence.** A server that hangs holds the first run after a restart 15 s instead of 8.

## 2026-12-17 · Cold discovery

A slow connector held up even a question answerable from chat. When a turn can discover tools later, a cold
listing gets 40 ms on the prompt path. The original request keeps its full deadline and populates the same
validated cache. Other turns share it. Retries after failures run in the background with the existing backoff.
Discovery stays available even when the pending server is the sole source.
A usable personal account binds the session to its requester even before the list returns (ADR 0099).

Exact calls, including through the global `use_tool`, and descriptions by exact name wait for their own servers.
The longest prefix identifies the account. When each search query names a connected app, the gateway waits
for all matching accounts and includes ready results from elsewhere. Broad searches, ambiguous names, approval
replay, connector-first checks and clients without discovery retain complete listings. Each invocation still
checks grants, policy, schema and approvals. `mcp-recovery.test.ts` holds a listing open while an unrelated
call finishes and checks recovery and revocation.
