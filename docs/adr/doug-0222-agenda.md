# doug-0222: Agenda, one place for the day's tasks and meetings

Status: accepted, 2026-12-23. This instance's own.

## Context

The Calendário tab showed meetings, deadlines and routine runs, but a person's tasks lived elsewhere, had no time of day and never came back on their own. Planning a day meant two pages, and writing down a task meant a form.

## Decision

1. **The tab is the Agenda** (`/org/<org>/calendar`, the address kept). It opens on Hoje. `?view=week` is Semana (seven rolling days) and `?view=calendar` is the calendar as it was, with every function. A link to an event (`?open=`, `?day=`) is the calendar's, and closing the event stays there.
2. **A plan is each person's own**: `issue_assignees` keeps the day, the time and the length someone means to spend. `issues.due_date` stays the deadline. A day that passed rolls to today. The deadline follows the plan only on a task that is that person's alone and whose deadline was the planned day.
3. **A task can repeat** (`issues.repeat`). Finishing it makes the next one.
4. **Tasks are written as they are said** ("ligar pro contador às 16h por 45 min"), read by rules in `packages/client/src/lib/agenda-phrase.ts`, never by a model: the same words always mean the same, at once and offline, and each piece found is shown and can be taken back. Portuguese, English and Spanish. Other languages read times in figures.
5. **A task written there is private to who wrote it**, as "Quem vê" says it on any task (administrators read every task, ADR 0151).
6. **The day fits tasks only when asked**: "Encaixar no dia" puts what has no time in the free spans. Nothing moves on its own, and every change has Desfazer.
7. **What agents have of the person's work** stands beside the day, what waits for approval first. Handing a task over is `askAgent`, undone by `takeBack`.
8. **A reminder** (`task_reminder`) goes out before a task's time and opens the task.
9. **The web and the phone share the logic**: `packages/client/src/api/agenda-day.ts` (what a day does), `lib/agenda.ts` (free time, fitting, what is now) and `lib/agenda-words.ts`. Each app only draws. On the phone, a swipe finishes a task or sends it to tomorrow.

## Consequences

- The new columns are in `EXTRA_COLUMNS`, outside the numbered migrations.
- A new way of saying a date or a time is a rule and a test in `agenda-phrase`, for the web and the phone at once.
- Early offers from agents to take a task, and buttons on the lock screen, are not part of this.
