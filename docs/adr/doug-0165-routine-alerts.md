# doug-0165: What a routine finds goes to Início, not to the chat

Status: accepted (2026-12-09). This instance's own; amends ADR 0053 (routines speak through `hand_off`) and
doug-0089 §4 (a routine's report as a card).

## Context

A routine posted its report in its conversation every time it found something: what it checked, what was missing and
what came next, as a card (`meta.routineReport`). A daily check of a posting queue posted a long card every morning.
Most of it was the routine's own work ("Conferido: 0 erros de conferência"), the one thing that needed a person
("aguardar o ok de alguém") came last, and the same pending items came back the next day as news. People stopped
reading, and a conversation filled with a cron's status.

A routine that works should be quiet. What needs a person is not a message to scroll past: it waits until someone
deals with it, and it goes away when it is dealt with.

## Decision

1. **What needs a person is an alert, on Início.** `hand_off` takes `alerts`: the whole list of what needs a person
   now, each `{key, title, text?, due_at?}` (at most 6). Each becomes a waiting notification of kind `routine_alert`
   (`routine-alert:<routineId>:<key>`) for who hears about the routine (its creator, else its agent's owner), shown in
   "Esperando você" on Início and on the phone's Decisões, never in the chat (`notifyRoutineAlerts` in
   `notification-producers.ts`).
2. **One thing, one alert, for as long as it is true.** The same key found again updates its row (no second sound when
   the words are the same). A key the next list leaves out is resolved for everyone, `[]` resolves all of them. The
   next run reads what is open (`openRoutineAlerts`, in its brief) and hands off again only when the list changes.
3. **Anyone's "Feito" resolves it for everyone** (`markNotificationDone`), and while the routine says the same words it
   stays resolved for that person. "Amanhã às 9h" snoozes it (the inbox's own snooze).
4. **The phone rings only with a deadline.** `due_at` within a day and a half pushes (`alertDueSoon` in `push.ts`);
   anything else waits on Início.
5. **The chat is the rare case.** `message` is optional and only for what the routine's instructions ask to be said
   there: a greeting, a digest, a reminder someone asked to get. A routine set to report every run (`report: always`,
   the digests of the templates) still posts its message. `report`, `proposals` and `wake_me` go only with a message.
   A run that hands off only alerts is `reported` with them as its summary and no message.

## Consequences

- A monitoring routine's conversation stays empty on quiet days and on busy ones; its page keeps each run's record.
- The waiting list (`GET …/waiting`) carries an alert's `detail` and `dueAt`; the lab's Início draws it with Feito and
  Amanhã on the row (`AlertRow` in `LabHome.tsx`), opening the routine.
- Alerts reach one person (the routine's creator). Sending them to more people (a channel's members, a role) is a
  later choice.
- Proposals (1-click actions) still need a message; moving them onto an alert is a later step.

## Addendum 2026-12-11: the phone rings when the desktop does

A routine asked to check something every few hours "and tell me" rang the desktop app (its banner follows `noticeOn`,
and an alert waits on the person) but never the iPhone: §4 dropped every alert without a `due_at`, and nothing rang it
later. What its run said outside the person's conversation (`routine_finished`) was in no notice category, so it never
pushed at all, and a routine's message in the person's DM held 45 s while the desktop app kept its socket open in the
background, and never pushed once it was read there.

1. **§4 changes:** an alert rings the phone unless its `due_at` is further than a day and a half away (`alertDueLater`
   in `push.ts`); one with no deadline rings, as its banner does. One with a far deadline still waits on Início.
2. **New words ring again.** An alert found again with other words updates its row (§2) and pushes once more, keyed by
   the update (`notify` in `notifications.ts`); the same words change nothing, as before.
3. **`routine_finished` is in "Rotinas"** (`NOTICE_KINDS.routines` in `notice-prefs.ts`), on by default; the push names
   the routine and quotes the first words of what was said.
4. **A routine's news never holds.** The 45 s hold while the person has the app open (ADR 0071 §7) is for someone
   watching a conversation; an open connection says nothing about a routine's news, which nobody sat in front of the
   app for. Routine and mission kinds, and a message posted by a routine, a reminder or `send_dm` (`unattendedNews` in
   `push.ts`), push at once whether or not a socket is open.

## Addendum 2026-12-16: an alert opens what it says, never the routine

A person tapped an alert on Início and got the routine's page: its instructions, written for the agent, and nowhere
the alert itself. The row had no better place to go, since a run that only alerts posts no message (§5).

1. **With a message, the alert opens the message.** A hand-off that posts and alerts ties the two: the alert's `source`
   keeps the channel, thread and message the person can read (`notifyRoutineAlerts`, `said` in `hand-off.ts`). Saying
   the same thing again moves it to the newest message without ringing. A channel the person leaves, or that goes away,
   takes the place off the alert and leaves the alert (`placeRoutineAlerts`): what it found is still true.
2. **With none, the alert opens itself**: its title, text whole, deadline, the agent and when, with Feito, Amanhã às 9h
   and the agent to talk to, its words already quoted (`RoutineAlertDialog` on the web, `/alert/{id}` on the phone).
   This replaces "opening the routine" above; the routine is a link there, by its name.
3. It is the same everywhere a notice opens: Início, the inbox, a push, the desktop's banner (`openTarget`).
4. A conversation stands for an alert on Início only while the alert's message is its last one (`askStandsFor`).

## Addendum 2026-12-16: ready-to-decide alerts, typed references, and direct reply

Building on the addendum above, alerts in Decisões now surface who owns them, where the underlying work lives, and let
the person reply in one click without hunting for a conversation.

1. **Typed references (`alerts[].ref`), validated on the server.** An alert may point at `{kind: "approval" | "task" | "file" | "card" | "message" | "url", id?, url?, label?}`. `notifyRoutineAlerts` checks org, existence, and recipient access, resolves target fields onto `source` (`approvalId`, `issueNumber`, `boardId`/`cardId`, `artifactId`, `channelId`/`threadId`/`messageId`, or external `https://` `url`), and drops invalid references without dropping the alert. The model never invents app routes. `source.runId` records the routine run that raised the alert.
2. **Structured visual card (`alerts[].card`).** An alert may carry a bounded, sanitized card payload (`diff`, `conversation`, `budget`, `choices`, `checklist`, `release`, `access`, `media`) plus optional `primaryAction`, `secondaryAction`, `whereLabel`, and `executorAgentId` so Decisões renders a ready-to-decide Vidro card instead of plain text.
3. **Direct reply in the agent's DM (`POST …/notifications/{id}/reply`).** Replying to a `routine_alert` checks `canTalkTo`, opens the person's DM with the alert's agent (`openDm`), posts through `postPersonMessage` with `meta.alertRef = {routineId, key, title, routineName}` (preserving steer, burst, and run-inbox), and stores `latest.reply = {text, at, messageId, channelId}` on that person's row. Replying does **not** resolve the alert; `Feito` or the next run omitting the key still does. `mergeLatest` preserves `latest.reply` across updates of the same key, and `openRoutineAlerts` passes it into the next run's brief.
4. **Ronda preserves approval IDs.** `forgottenApprovals` in `ronda-changes.ts` includes `[approval:<id>]` so the ronda links back to real approvals instead of summarizing them as text.
5. **Actionable destinations.** `openTarget` (shared by web, LabHome, and mobile) opens the validated `ref` or posted message first, else the alert's own dialog/sheet (`alertAlone`), never the routine's raw instructions; `Ver execução` (`?open=<routineId>&tab=runs&run=<runId>`) and `Ver rotina` remain secondary actions on the card.
