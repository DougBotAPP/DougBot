# doug-0153: One-off scheduled tasks

Status: accepted, 2026-12-08. This instance's own. Builds on ADR 0053 (routines and unattended work), ADR 0015's
addendum (actions approved ahead) and doug-0128 (finite routines).

## Context

- People ask for something done once at a set time: "envie uma mensagem pro John às 17h". An agent had two tools,
  neither right: `schedule_reminder` speaks only to whoever asked, in the conversation it was asked in, and
  `create_routine` makes work that repeats (a cron for "às 17h" fires every day) and whose run may only DM its creator.
- A once routine (`trigger_type` `once`) already existed, but only an approved-ahead action (`schedule_action`) or the
  app's form made one, and several details were wrong for a single moment:
  - it fired up to 59 seconds late, spread like a routine's slot;
  - pausing it dropped `next_run_at`, so turning it back on could never fire it again;
  - a reminder was stored with `report` `when_new` and changed the list without telling the apps;
  - the apps showed one-offs among routines, and the phone offered only the next 14 days and every half hour.

## Decision

### 1. `schedule_once`, for any member who may post

- A tool of its own (scope `schedule:write`, run-policy area `elsewhere`, like `schedule_reminder`): `title`, `at`
  (the person's words or ISO, read in their zone by `parseWhen`), `message` or `instructions`, an optional `recipient`
  and `delivery_mode`.
- Who may schedule one is who may post in the conversation (`createOnceTask`: `post` and `canTalkTo`), never
  `manage_routines`: a one-off is a message for later, not standing work.
- A time that repeats ("toda segunda", a cron) is refused and points to `create_routine`. `create_routine`'s schedule
  description and the prompts (`capabilities.ts`, the `schedule` tool group) say a single moment is `schedule_once`.
- The row is a once routine with `report` `always`, the conversation it was asked in as its target, and on that target
  `recipient` (`dm` with a user id, `channel`, or `whatsapp` with a conversation or phone) and `delivery`. It shows in
  Rotinas, is cancelled with `cancel_reminder` and is listed by `list_routines` with `kind` `once` (`recurring`, the
  default, keeps the old answer; `all`).

### 2. Two ways to deliver

- `send_exact` (the default with a recipient): at its time the server posts `message` as the agent's, word for word,
  with no model run (`deliverOnceExact` in `packages/engine/src/once-tasks.ts`). A DM opens the agent's DM with the
  recipient; a channel needs the agent there and the creator still able to post. The run is recorded as `reported`,
  code `once_sent`.
- `run_agent` (the default without one): the agent runs then with the instructions, as a routine's background run,
  told it is a one-off task and who it is for.
- At its time everything is checked again: the creator still a member who may post, the recipient still a member. A
  recipient who left skips the slot (`recipient_unreachable`), the creator is told, and the task ends.

### 3. A DM to the person it names, and only for a one-off

- A routine's run may DM only its creator (ADR 0053). A one-off task's run may also DM the user its `recipient`
  names, re-checked at the call (`oneOffDmRecipient`); every routine that repeats keeps the old rule.
- The recipient is not asked whether they talk to the agent: the creator asked for the message and is the one checked
  (`canTalkTo` at creation and again when it fires).

### 4. WhatsApp, approved when it is scheduled

- A WhatsApp recipient always takes `run_agent`, and the message is prepared ahead (`prepareAhead` with `oneOff`):
  the person approves the exact `whatsapp_send` call now, on a card, unless the agent never asks.
- `whatsapp_send` (`ONE_OFF_AHEAD`) is the only tool a one-off may prepare this way, and only when built in. The
  guardrails apply when it is scheduled (`oneOffGuardrails`): the kill switch, the outbound policy and DLP refuse it;
  a DLP "approve" match or a mandatory approval rule forces the card even for an agent that never asks.
- At its time the task's run sees `whatsapp_send` (only a one-off WhatsApp task's background run lists it) on the
  numbers its creator is on, and `run_approved_action` sends the approved call; the run policy that keeps routines
  from sending is set aside only for that call, matched by routine slot and input hash (`oneOffAheadApproved`). Other
  words from that run are refused. The gateway's usual checks (guardrails, DLP, the kill switch) run again on the send.

### 5. The engine

- `fireSpread` is 1 for `once`: a one-off fires at its minute, never spread over it.
- `routines.once_at` (added through `EXTRA_COLUMNS`) keeps the moment through a pause. Turning a one-off back on
  (`setRoutineActive`, `updateRoutine`) restores that moment, or refuses with `routine.once_in_past` when it has
  passed. Approved-ahead actions still end with a pause, as before (their slot moved).
- `createReminder` stores `report` `always` and publishes the list change, as `cancelReminder` now does.
- `POST …/routines/parse-schedule` takes `allowOnce`: a single moment comes back as `{ ok, once, at, description,
  timezone }` (`parseScheduleOrOnce`); without it, nothing changes.

### 6. The apps

- Web Rotinas and the phone's list: a kind filter (Todas, Rotinas, Tarefas únicas, Concluídas; `?kind=` on the web)
  and a mark on each row ("Tarefa única" or "Recorrente").
- The web dialog and the phone's form start with "Tarefa única" or "Rotina recorrente". A one-off hides the trigger
  kinds, the starting points and "when it posts"; its phrase box stays and reads one moment (`allowOnce`), saying when
  the words repeat. The phone picks any day of the next year and any five minutes (`FIVE_MINUTES`).

## Consequences

- "Envie uma mensagem pro John às 17h" is one row that fires once, at 17:00, and ends; nothing repeats.
- A one-off's recipient widens what that one run may reach; recurring routines, `schedule_reminder` and
  `schedule_action` keep their rules.
- A paused WhatsApp one-off needs its message approved again when turned back on.

## Conditional messages (2026-12-15)

For a DougBot follow-up that should stop on a reply or attachment, keep the preview in
`verifications` for two hours. Require the requester to confirm in the same conversation and thread
after the preview. Consume the matching preview once, binding the text, time, destination and condition
to that confirmation. Changing the destination requires a new preview.

Before sending, recheck the expected person's messages. Any attachment from that person satisfies
an attachment condition. This check makes no claim about the file's contents.

## Addendum 2026-12-23: a recurring routine sends on its own terms

§4 said the run policy "keeps routines from sending" on WhatsApp. A recurring routine now sends with a card
(docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-12-23). A one-off to a WhatsApp recipient is as before: only
`run_approved_action` of the message approved for it goes, and other words are refused (`otherOneOffSend` in the
gateway), never asked at its time.
