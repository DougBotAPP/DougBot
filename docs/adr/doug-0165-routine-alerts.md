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
