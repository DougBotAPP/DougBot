# doug-0127: Meetings hub (`Reuniões`)

Status: accepted (2026-12-04), phase 1 built · This instance's own · Builds on doug-0126 (meeting bot)

## Context

The meeting bot (doug-0126) joins a Google Meet or Teams call when someone pastes its link, and leaves a transcript
and minutes in the Drive. People asked for one place for their calls: what is coming up and whether the Doug will be
there, a way to schedule and invite without leaving DougBot, and the transcripts of past calls in one list. Calendar
data and meeting text come from outside the workspace, and a meeting link (a Teams link carries its passcode) is a
secret: whoever has it walks in.

## Decision

A `Reuniões` page and a set of agent tools, delivered in three phases on top of doug-0126. Project boards stay where
they are (Tarefas and Quadros, docs/adr/doug-0050-boards.md); the hub links to them later but never holds a board.

### Phase 1 (this change)

1. **Agenda.** `meeting_scheduled_events` holds each person's upcoming meetings for 14 days, read from DougBot's own
   calendar (`calendar_events`, always there) and the person's connected calendars: the native Google Workspace
   connection (ADR 0170) with the Calendar scope, theirs or a team one they set up or that they manage connectors for.
   Microsoft Teams (Composio, ADR 0107) and Composio's Google Calendar show as connected but are not read here yet.
   A row is one person's view of an event, so its key is `(org_id, owner_user_id, provider, external_event_id)`: the
   same Google event on two people's calendars is two rows, each with its own auto-join choice. A list older than 10
   minutes is read again before it is shown; events gone from a calendar leave the agenda.
2. **Links sealed.** The call's link is found in the conference data, location or description (`findMeetingUrl`,
   validated by doug-0126's `parseMeetingUrl`) and sealed like a session's (`sealSecret`, AAD
   `meeting-event-url|<org>|<owner>|<provider>|<event>`). Stored descriptions keep only the redacted label, and
   passcodes become dots (`redactMeetingText`). The link is opened only to send the bot in.
3. **Schedule, move, cancel.** From the hub or an agent: on Google Calendar (with `conferenceDataVersion=1`, so Google
   makes the Meet link, and `sendUpdates=all`) or on DougBot's calendar (members invited as attendees, outside emails
   kept on the hub's row, a pasted Meet or Teams link as the location). Every change is in `audit_log` without the link.
4. **Auto-join.** Each person's rule (`meeting_calendar_rules`: `manual` by default, `ask_before`, `auto_external`,
   `auto_all`; skip private events, skip 1:1s, lead minutes, where the card goes) and each event's override
   (`inherit` | `always` | `never`). With a bridge, the meeting bot's poll tick (`autoJoinDueMeetings`) starts the
   session for every meeting whose decision is "join" once its lead time is reached, as the person, with
   `source: "calendar"`; doug-0126's quotas, transparency gate and dedup by link still apply. `ask_before` puts an
   "Entrar agora" first on the page when the call is near; it starts nothing by itself.
5. **Agent tools.** `meeting_list_upcoming` (`calendar:read`) and `meeting_schedule`, `meeting_reschedule`,
   `meeting_cancel` (`calendar:write`, sensitive) for any run a person is behind, with or without the bridge. Scheduling
   without attendees asks nobody; inviting, moving and cancelling tell other people, so they ask first. What a
   calendar says reaches the agent only inside `untrustedBlock`.
6. **The page.** The call in progress with "Sair da reunião"; Próximas (calendars, rule, meetings by day with
   "Doug entra", "Entrar agora", Remarcar, Cancelar, "Nova reunião"); Transcrições & Atas (sessions in the
   conversations the person reads, searched by title, people or what was said, with the transcript and the Drive's
   minutes); Insights (counts and minutes now). It is reached from the rail's "…" beside Calendário and from Ir para.
7. **The bot's camera.** `deploy/meeting-bot/avatar.ts` composites the official icon PNG onto the dark 640×360 1 FPS
   frame and falls back to the drawn badge without it; the Teams pre-join turns the camera on when it starts off.

`meeting_sessions` gains `template_id` (default `executive`) and `summary_json` for phase 2. Both new tables are
erased by a workspace reset (they are read again from the calendars); they are made by `EXTRA_COLUMNS`.

### Phase 2

Minutes templates (executive, sales, one-on-one, retro) writing `summary_json`; a briefing before each call
(`briefing_json`: who is coming, past meetings with them, open tasks); "send to project" turning action items into
tasks in a board the person picks (the board stays in Tarefas/Quadros); a follow-up email draft for approval.

### Phase 3

Questions across meetings ("what did we promise this client?") answered from the transcripts with citations, and
aggregated insights (recurring themes, open commitments, talk time) on the Insights tab.

## Consequences

- No new dependency: Google Calendar through the existing native connection, DougBot's calendar through
  `calendar.ts`, the bot through doug-0126.
- Teams calendars are visible but not read until Microsoft's calendar API is connected natively.
- A person's agenda is theirs: other members never read their rows, even for the same event.
