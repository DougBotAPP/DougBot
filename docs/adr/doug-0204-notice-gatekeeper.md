# doug-0204: One gatekeeper for every notice nobody asked for

Status: accepted, 2026-12-17. This instance's own. Changes the limits of [doug-0080](doug-0080-instinct-mode.md)
(the check-in's two a day), [doug-0020](doug-0020-doug-sector-cards.md) (the six cards a day) and the pushes of
[0035](0035-phone-app.md) and [0071](0071-browser-push.md) (a push kept 24 hours by its provider).

## Context

Several parts of the server speak to a person on their own, and each kept its own limit without anyone adding them up:
instinct mode's check-in two a day between 09:00 and 19:30, the right hand's sector cards six a day besides the brief,
the ronda every hour for every member, the "Aprendi a fazer isso" routine offer, the GIF after a reply, the proposals
a routine's report brings. On a busy day a person could get a dozen interruptions, at any hour: nobody had a quiet
night, and a push waited 24 hours at Apple, Google or the browser's push service, so a phone that came back online at
03:00 rang with yesterday's news. "Agora não" on a proposal taught nothing: the next day brought the same thing.

## Decision

1. **One gatekeeper per person, in the engine** (`packages/engine/src/notice-gate.ts`). Every notice the person did not
   ask for goes through `gateNotice` before it is said, with its source, a category, the item's key, what the source
   thinks it deserves (`wanted`) and how long it stays true (`validUntil`). What does not go through it: an answer to
   someone who wrote, a reminder the person set, a routine the person created, an approval the person is waiting on
   for a task of theirs. Their pushes still keep the quiet hours (§4), but for what is critical.
2. **Four ways out:** `silent` (never said), `digest` (said in the day's summary), `now` (said now, may ring) and
   `approval` (a card that waits in the conversation for the person's decision, ringing nothing). A source that can't
   tell (its judge failed, or it has no verdict) passes `wanted: null`, which is never `now`: it goes to the summary.
3. **Limits.** One summary a day, and only when it has something to say: the right hand's brief at the ronda that opens
   the day (`deliverSectorCards`) is that summary, and it now also lists what the gatekeeper kept for it. One
   interruption a day by default (`now` that rings); the person may choose two or three ("Avisos por dia"). Their own
   reminders are outside the count, and so is what is critical.
4. **Quiet hours.** 22:00 to 08:00 in the person's time zone by default ("Não incomodar", editable, the same start and
   end turning it off). While quiet, only the person's own reminders and the critical alerts listed in code
   (`CRITICAL_PUSH_KINDS`: someone using their device now, their workspace's standing) ring. A notice wanted `now`
   during the quiet is `held`; when the quiet ends the workers' `noticeGate` tick looks at it again: what stopped being
   true (`validUntil`) is dropped, the rest waits for the summary. Nothing is sent at 08:00 in a burst. A push held by
   the quiet is not sent later either: it stays in the inbox, and the summary says how many came. Every push carries
   an expiry (`PushMessage.ttlSeconds`, APNs `apns-expiration`, FCM `android.ttl`, Web Push `TTL`) that ends before the
   next quiet starts and before the notice stops being true, so a phone offline overnight is never woken by it.
5. **Learning from the reaction.** "Agora não" drops that item only: the same key is silent from then on. "Menos
   disso", beside every "Agora não", sends the whole category to the summary. Three notices of a category in a row
   with no reaction (no press, no answer from the person in that conversation) make the gatekeeper ask once, in the
   next conversation the person opens with the agent that sent them: keep telling me, or only in the summary. Left
   unanswered for a day, the category goes to the summary.
6. **A record of every notice** (`unasked_notices`, one row each, made by `EXTRA_COLUMNS`): source, category, key, way
   out, reason, whether it rang, its status (`held`, `queued` for the summary, `delivered`, `digested`, `dropped`,
   `uncertain`) and the person's reaction, to measure it. When the push provider does not confirm the delivery of a
   notice that rang, it is marked `uncertain` and stays in the chat as it is: it is neither sent again blindly nor
   moved to another channel (the outbox does not retry it).

## Inventory (who speaks on their own, and how each is gated)

| Source | Category | What it asks for |
| --- | --- | --- |
| Instinct mode's check-in (`sweepInstinctCheckIns`) | `check_in` | `now`; its own 2-a-day limit is gone, the 09:00–19:30 window stays |
| Sector cards that arrived (`deliverSectorCards`) | `sector_card` | `now` (they are urgent by construction); the six a day stay as a ceiling |
| The day's brief | `digest` | the summary itself, once a day |
| A ronda's report (`deliverRoutineReport`, scheduled slots that aren't the day's opening) | `ronda` | `now` when its changes were urgent, else the summary: the report is still posted in the conversation, marked `meta.heldForSummary`, and notifies nobody (`quietForPeople`); the run itself is never skipped, so the ronda's own work (tasks, answers in other places) goes on |
| "Aprendi a fazer isso" routine offer (`announceLearned`) | `learned_offer` | `approval`, ringing nothing; the offer is left out when the gate says no |
| A GIF after a reply (`agents.media`) | `media` | `now`, ringing nothing; never in a summary |
| A routine report's proposals (`hand_off`) | `proposal` | `approval`; a dismissed one never comes back |
| Pushes during the quiet hours (`deliverPush`) | `held_push` | held, counted in the next summary |

A new source that speaks on its own calls `gateNotice` first. A new critical push kind is listed in
`CRITICAL_PUSH_KINDS` with the reason.

## Consequences

- With nothing set, a person gets at most one interruption and one summary a day, and nothing rings at night.
- Configurações › Notificações (web) and Você › Notificações (phone) show "Não incomodar" and "Avisos por dia",
  also in simple mode. The settings live per person and workspace in `organization_members.notice_gate`.
- A workspace without the right hand's rondas has no daily summary: what the gatekeeper keeps for it waits, and is
  dropped when it stops being true. The inbox keeps every notification either way.
- WhatsApp and Telegram are not proactive channels here; they keep their own rules.
