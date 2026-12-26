# doug-0238: Realtime events carry the change, the lists stay where they are

Status: accepted, 2026-12-25. This instance's own.
Code: `packages/engine/src/channel-activity.ts` (`activityDelta`, `activityFor`), `apps/server/src/realtime/ws.ts`
(the `channel.activity` fan-out), `packages/client/src/lib/channel-activity.ts` (`channelsWithActivity`),
`patchChannels` in `packages/client/src/api/queries.ts`, `readAgentStatuses` in
`packages/client/src/realtime/machines.ts`, `packages/client/src/lib/agent-status-rows.ts`, `agentIds` on
`GET …/agent-status`.

## Context

`channel.activity` said only "something was said in this channel": every member's app read its whole channel list
again, once per burst. One message in a channel of 200 people online was 200 reads of everyone's list (about 60 KB each,
12 MB in all, each a lateral read per channel). `agent.status` said only which agent moved, and every app in the
workspace read every agent's status again: one run of one agent, two events, was 400 reads of the whole team.

## Decision

1. **A top-level message's activity carries what it changes in the list** (`message`): its id and time, whether it
   counts as unread (`listChannels`' rule, in code: not a quiet notice, a reply's GIF or a silent anchor), whether it
   mentions this member, and the last message it becomes, with its author's name, looked up once per message. Each
   member's frame is one of two, written once for all sockets.
2. **The app writes it into the list it holds** and reads nothing: the preview, one more unread and mention (at most
   100, the server's cap), none when it was read past already, only the preview when the same message is said again.
3. **Anything it can't tell has the list read, as before**: no `message` (an older server, a thread's reply, which
   counts only for its followers, a routine's call, which counts with no preview, a preview too big for NOTIFY), a
   channel it doesn't list or isn't in, a list with a newer message, a read or boot of the list on its way, the channel open on
   a screen there (its own reads decide what is unread), and a list last read over 5 minutes ago
   (`CHANNELS_PATCHED_FOR_MS`), so what no event says (a deletion, an edit, an event lost with the socket still up)
   is right again by then. A reconnect reads everything, as before.
4. **`agent.status` reads only the agents it names**: `GET …/agent-status?agentIds=` answers their rows, which the app
   writes into the team's list, once per burst with every agent that moved. The whole list reads when none is held, a
   read or boot of it is on its way, more than 50 agents moved in one burst, or the row's read fails; out-of-order
   answers never overwrite a newer answer or a whole read; an older server answers the whole list, which replaces it.
5. Fields are only added: older apps ignore `message` and read their lists; the 30-second poll of the statuses stays.

## Consequences

One message in a channel of 200 people online is no read of the channel list instead of 200; one agent's run is 400
reads of one row instead of 400 reads of the team. The list in an app can be off for up to 5 minutes where no event
says so, as it could before between two messages.
