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
   for a task of theirs. Their pushes still keep the quiet hours (§4), but for what is critical. Pushes of kinds nobody
   asked for that are made outside a source of the table below (`unaskedPushCategory`: an agent's proposal waiting on
   an admin, a team watch, an alert of someone else's routine) go through it in `gatePush`, once per version of the
   notification (`pushVersionKey`: `push:<id>:<count>`, so a retry of the job is the same notice), and the notice is
   tied to its notification (`refs.notificationId`). The apps' banner and sound (`notification.upserted`'s `alert`,
   which the desktop app's banner, the web tab and the sound read) ask that same verdict for the same version
   (`alertOf` in `notifications.ts`): one decision for the push and the event, never two counts. The push job carries
   the version its banner was decided for (the payload's `count`), so a row counted again right after its event never
   gets a second verdict; and a producer that knows how many things one event stands for makes the row with that count
   at once (`NotifyInput.count`: the team's watch naming several agents), one operation and one verdict. Held by the
   quiet or kept for the summary, the notification is in the inbox with no banner and no sound; a version the quiet
   held stays held however late its push job runs (`refs.pushKeys` on the `held_push` row, one row per notification
   remembering every version it held). A reminder the server sends of a notification (an agent still needing the
   person in the browser an hour later, the day's "Esperando você" for an approval, an agent's question or a secret)
   is a moment of its own (`push:<id>:remind:<time>`, the job's `remind`): what the night held of the row before never
   silences it, and its banner, sound and push share its one verdict. A reminder inside the quiet is held like
   anything else.
2. **Four ways out:** `silent` (never said), `digest` (said in the day's summary), `now` (said now, may ring) and
   `approval` (a card that waits in the conversation for the person's decision, ringing nothing). A source that can't
   tell (its judge failed, or it has no verdict) passes `wanted: null`, which is never `now`: it goes to the summary.
3. **Limits.** One summary a day, and only when it has something to say: the right hand's brief at the ronda that opens
   the day (`deliverSectorCards`) is that summary, and it now also lists what the gatekeeper kept for it. It always
   comes after the person's quiet hours: an opening ronda inside them leaves the brief to the job `notice_gate.brief`
   (`DEFERRED_BRIEF_JOB`), a minute after they end, whatever the hour. One
   interruption a day by default (`now` that rings); the person may choose two or three ("Avisos por dia"). Their own
   reminders are outside the count, and so is what is critical. What spends it, and what counts as said for three
   ignored (§5), is what the person sees arrive (`reachOf`), recorded honestly in `refs.reach`:
   - A notice said as a **message in the conversation** (a check-in, a sector card, an offer, a ronda's report, a team
     card) is something the person will read: `chat`, always `delivered`, always counted, whether they have a device or
     the app open or not. Past the day's interruptions it goes to the summary like anything else, so a person on the
     web with no Web Push and the tab closed still gets one, not a pile.
   - A notice that is **only a notification** (`gatePush`: a proposal waiting, the team's watch, someone else's
     routine's alert) counts only if it rang: its banner shown by an open app (`app`), or its push taken by a device
     (`device`). Having a device is not a push delivered: while its push is on its way the notice is `sending`, which
     holds the interruption (so two at once can't both take the last one) and is settled by the push job
     (`noticePushSent`: `delivered` when a device took it, `unreached` when nothing was sent, `uncertain` when the
     provider refused it) or, past `SENDING_KEPT_MS`, by the workers' tick (`unreached`; a push job that still sends
     after that, behind a stopped worker, makes it `delivered` again, since the phone rang). A merge into an open row
     pushes nothing (the banner's caller says so, `alertOf`'s `pushes`): with the app closed it is `unreached`, spends
     nothing and is not one of three ignored.
   - "The app open" is the server's presence, the one that tells the workspace who is online (`announcePresence`, ADR
     0084; `setNoticePresence`). Where that presence is one process's memory and the apps' events cross replicas, a
     person's socket may be on another replica: whichever replica's socket shows a banner says so
     (`notification.upserted` carries the gated notice's id, `noticeBannerShown` in `realtime/ws.ts`), and the notice
     becomes `delivered` by the app, counted. A push no device confirmed did not interrupt (`uncertain`); a message
     whose push no device confirmed was still said in the conversation (`delivered`, `refs.pushUncertain`).
4. **Quiet hours.** 22:00 to 08:00 in the person's time zone by default ("Não incomodar", editable, the same start and
   end turning it off). While quiet, only the person's own reminders and the critical alerts listed in code
   (`CRITICAL_PUSH_KINDS`: someone using their device now, their workspace's standing) ring. A reminder is the person's
   own only when the message says so at its origin (`meta.ownReminder`, the person's id, written only by a reminder
   routine the person made for themselves): `latest.reminder` is written by the server too (an agent's "still needs
   you" nag) and never counts. A notice wanted `now` during the quiet is `held`; whoever reads it next looks at it
   again (`releaseHeld`): the summary as it is built (`pendingDigest`), else the workers' `noticeGate` tick, which goes
   through people in order a page at a time so the ones still quiet never keep the others waiting. What stopped being
   true (`validUntil`) is dropped, the rest waits for the summary, so what is still true at the summary is said there.
   Nothing is sent at 08:00 in a burst. A push held by the quiet is not sent later either: it stays in the inbox, and
   the summary says how many came. The person's own "Volto a avisar" (a snoozed notification) that comes due inside
   the quiet waits for its end and then rings as a notice. Each wake is a notice of its own that the person asked for
   (`push:<id>:woke:<time>`, the job's `wake`): it never inherits the verdict of the push it snoozed, is outside the
   day's limit and never goes to the summary; what the quiet held of it is then `delivered`. Every push carries an expiry (`PushMessage.ttlSeconds`, APNs
   `apns-expiration`, FCM `android.ttl`, Web Push `TTL`) that ends before the notice stops being true and, for what may
   not ring in the quiet, before the next quiet starts, so a phone offline overnight is never woken by it; what rings
   through the quiet (the person's own reminder, the critical) is not cut at its start.
5. **Learning from the reaction.** "Agora não" drops that item only: the same key is silent from then on. "Menos
   disso", beside every "Agora não", sends the whole category to the summary. Any press on a notice's card is a
   reaction (its own buttons, recorded `acted`; opening what it points to, `opened`, through
   `POST …/blocks/{artifactId}/opened`), and so is an answer from the person in that conversation. For a push, so is
   dealing with that very notification (`noticePushReacted`): reading or opening it (`opened`), finishing or snoozing
   it, or deciding what it asked (a proposal, a board's request: `decidedByPerson`), recorded `acted`. Tapping its push
   opens it, on the phone as on the web: the tap reads that notification by its id (`readTappedPush` in the phone's
   `features/push/open-read.ts`, `useOpenPushed` on the web), recorded `opened`. Clearing the
   inbox at once ("Marcar tudo como lido", "Concluir todas") reacts to nothing in particular and is no reaction, so the
   person who only clears the dot is the one who gets the question; "Menos disso" and
   the question's answers are recorded as `less` and `kept`. Three notices of a category in a row with no reaction make
   the gatekeeper ask once, in the next conversation the person opens with the agent that sent them: keep telling me,
   or only in the summary. Two devices opening it at once ask once (a lock per person). When that conversation is not
   opened in two days (`ASK_ROUTE_MS`), or the agent is gone, the right hand asks in its own conversation, naming whose
   notices they are. Left unanswered for a day, or never asked in five days (`ASK_PENDING_MS`), the category goes to
   the summary. Configurações › Notificações (web) and Você › Notificações (phone) list what went to the summary, each
   with "Voltar a avisar" (`PUT …/notification-prefs` with `restore`), which brings it back and is never asked again.
   Resetting a workspace (ADR 0201) erases its notices and, with them, what the gatekeeper learned of them: the
   question waiting and the categories sent to the summary (`organization_members` is `RESET_PARTIAL`); the person's
   quiet hours and notices a day stay.
6. **A record of every notice** (`unasked_notices`, one row each, made by `EXTRA_COLUMNS`): source, category, key, way
   out, reason, whether it rang, how it reached the person (`refs.reach`), its status (`held`, `queued` for the
   summary, `sending`, `delivered`, `digested`, `dropped`, `uncertain`, `unreached`) and the person's reaction, to
   measure it. When the push provider does not confirm the delivery of a
   notice that rang, it is marked `uncertain`, and so is its message (`meta.noticeUncertain`): the chat shows one quiet
   line under it, on the web and the phone, that the phone's notice may not have come. It is neither sent again blindly
   nor moved to another channel (the outbox does not retry it).

## Inventory (who speaks on their own, and how each is gated)

| Source | Category | What it asks for |
| --- | --- | --- |
| Instinct mode's check-in (`sweepInstinctCheckIns`) | `check_in` | `now`; its own 2-a-day limit is gone, the 09:00–19:30 window stays. Kept for the summary, its question waits for the next one (`digestValidUntil: null`, at most `QUEUED_KEPT_MS`) instead of expiring with its window to interrupt, and is dropped only when the person answers it first: in their one-to-one conversation with the agent, any word after it; where it was asked (a channel or a group conversation), a reply in the question's thread (`refs.threadId`), a mention of the agent, or their first word at the top right after the question (`refs.questionId`) with nobody speaking in between. Anything else they say there is no answer |
| Sector cards that arrived (`deliverSectorCards`) | `sector_card` | `now` (they are urgent by construction); the six a day stay as a ceiling |
| The day's brief | `digest` | the summary itself, once a day |
| A ronda's report (`deliverRoutineReport`, scheduled slots that aren't the day's opening) | `ronda` | `now` when its changes were urgent, else the summary: the report is still posted in the conversation, marked `meta.heldForSummary`, and notifies nobody (`quietForPeople`); the run itself is never skipped, so the ronda's own work (tasks, answers in other places) goes on |
| "Aprendi a fazer isso" routine offer (`announceLearned`) | `learned_offer` | `approval`, ringing nothing; the offer is left out when the gate says no |
| A GIF after a reply (`agents.media`) | `media` | `now`, ringing nothing; never in a summary |
| A routine report's proposals (`hand_off`) | `proposal` | `approval`; a dismissed one never comes back |
| An agent's memory or skill proposal waiting on an admin (`proposal_waiting`), a dashboard proposal (`dashboard_proposal`) | `proposal` | `now`, in `gatePush` |
| The team's watch (`team_watch`) | `team_watch` | `now`, in `gatePush` |
| The team's day and week cards (`team-week.ts` through `postFromLodi`) | `team_card` | `now`; held for the summary, the card is posted quietly |
| An alert of a routine someone else made (`routine_alert`) | `routine_alert` | `now`, in `gatePush` |
| Pushes and banners during the quiet hours (`gatePush`, from `deliverPush` and `notify`) | `held_push` | held, counted in the next summary |

What stays outside, and why: a person's "Pedir a um admin" (`change_request`, someone asked); the approvals waiting
on the person (`approvals` digest, which rings nothing, and every request someone waits on: `join_request`,
`admin_ask`, `whatsapp_needs_person`, a device's request, `secret_request`, an agent's question); the right hand's first
task after the onboarding (the person is entering that conversation, nothing rings); a widget's alert (the person set
it) and a failed widget (inbox only); the person's own work and routines (`run_failed`, `routine_*` of their own); the
account's state to act on (`wallet_credits`, `usage_limit`, `ai_limit`, `plan_reset_unknown`); the welcome; and
`CRITICAL_PUSH_KINDS`.

A new source that speaks on its own calls `gateNotice` first. A new critical push kind is listed in
`CRITICAL_PUSH_KINDS` with the reason.

## Consequences

- With nothing set, a person gets at most one interruption and one summary a day, and nothing rings at night.
- Configurações › Notificações (web) and Você › Notificações (phone) show "Não incomodar", "Avisos por dia" and what
  went to the summary with "Voltar a avisar", also in simple mode. The settings live per person and workspace in `organization_members.notice_gate`.
- A workspace without the right hand's rondas has no daily summary: what the gatekeeper keeps for it waits, and is
  dropped when it stops being true. The inbox keeps every notification either way.
- WhatsApp and Telegram are not proactive channels here; they keep their own rules.
