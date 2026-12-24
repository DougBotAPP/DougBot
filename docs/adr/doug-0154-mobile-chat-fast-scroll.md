# doug-0154: A phone conversation opens fast and goes to its end in one tap

Status: accepted, 2026-12-08. This instance's own. Builds on doug-0147 (the phone app keeps still and solid; `CALM`
stays on) and on the reads of ADR 0268 (catching a workspace up on a reconnect).

## Context

People said the phone app felt unpolished: conversations took long to open, and the round "go to the latest" button
had to be tapped again and again before the newest messages showed. Reading the code found these causes.

Opening a conversation:

- The screen read the latest page (100 messages with their cards). A moment later the channel's subscription was
  confirmed and `catchUpChannel` read the same page again, whole, to add what was posted in between.
- The chat asked the server for its active runs on mount and again at that confirmation.
- Closing a conversation dropped what made the next read incremental, so going back to a chat seconds later read the
  whole page again.
- The read mark (`POST …/read`) went out at once. A write moves the server's read cache on (`read-cache.ts`), so the
  screen's other reads, still on their way, were answered from the database.
- The copy from the disk marked every list stale on restore, so all of them read at the same moment as the first
  screen; the five recent conversations were prefetched all at once beside them.
- The list was handed its render function as `extraData`. That function was made anew every time one of the screen's
  queries settled, and each time the list redrew every mounted row.
- With messages already kept, the list still waited 700 ms behind the skeleton.
- The copy from the disk keeps the newest 50 messages, less than a page (100). Asking for older messages while that
  copy showed took it for a short page and marked the conversation's start for good, so nothing older ever loaded.

The round button: it scrolled to the end with an animation. The list aims that scroll at row heights it guesses
(`ESTIMATED_ROW`, about 110 points) for rows it has not drawn. On the way it draws the tall replies it passes (300 to
1,200 points), the end moves past the target, the list gives the scroll up after its few checks and stops following
the end, and the button shows again mid-conversation. The screen also said "at the end" before the scroll started,
and the composer's first measurement never took the list to its end, so the last message could stay under the box.

## Decision

Loading:

1. `catchUpChannel` reads only what came after the list's newest message, with `NEWER_READ_MARGIN_MS` of overlap
   (`newerThanKept` in `packages/client/src/api/queries.ts`). It reads the page whole when nothing is kept or when the
   gap is a full page. A message edited while the list wasn't listening is left to the list's own read.
2. A conversation whose last screen closed while its list was current reads incrementally (`keptLive`) when it opens
   again within `REOPEN_NEWER_MS` (5 minutes). Closing still marks it stale, so it is always read when shown again. A
   reconnect (`catchUpWorkspace(…, true)`) forgets every kept list, and the next read is whole.
3. Messages pages read from the server are recorded per query client (`messagesServed`). A copy from the disk is not
   one: a short copy waits for the server's page before it counts as the start of the conversation (`olderStep`,
   `atConversationStart` in `apps/mobile/src/features/chat/older-pages.ts`).
4. The chat asks for its active runs once on opening, at the subscription's confirmation. If no confirmation comes
   within `SUBSCRIBED_WAIT_MS`, for example because a screen underneath already subscribed, or if the socket is
   closed, it asks without one (`watchActiveRuns`, `runs-check.ts`).
5. The read mark waits until the conversation's first read lands or fails.
6. The phone restores the disk copy with `revalidate: "stale"`: lists keep their ages, and what was not read again by
   then is asked for `REVALIDATE_RESTORED_MS` (4 s) later. The recent conversations are prefetched one at a time.
7. The list is handed one render function for its whole life (`useLatest(drawRow)`). Its `extraData` is an object of
   the values rows display, and it keeps the same identity while those values do not change (`keepRowData`). Press
   handlers are stable functions. Size estimates stay per row type (`rowType`). Legend List 3.7.3 has no per-item
   estimate callback, and it averages the measured sizes of each type.
8. A conversation that opens with its messages already kept shows its list after at most `SHOW_KEPT_LIST_MS`
   (250 ms; 120 ms since the addendum of 2026-12-22) instead of 700.

The round button, in `apps/mobile/src/features/chat/scroll-end.ts` (`createEndLanding`):

1. A tap clears the reading hold at once, in its ref and its state. The scroll waits one frame, so the render that
   switches `maintainScrollAtEnd` back on is in before it starts.
2. Farther than `JUMP_SCREENS` (2) screens from the end, or with unmeasured rows between what is drawn and the end
   (`unmeasuredAfter`), the trip jumps without animation. Close to the end, over measured rows, it animates.
3. For `LANDING_MS` (800 ms) after the tap, every change in content size or in the list's frame takes the list back
   to the end without animation. When the person drags the list, the trip stops where it is.
4. The screen counts the list as at the end, and clears the button and its count, only after it lands within
   `LANDED_PX` of the end. While a trip lands, the list briefly stopping to follow the end does not bring the
   button back.
5. The composer's first measurement takes a list that follows the end to its end, without animation, like the box
   growing does (`composerRepins`).

## Consequences

- Opening a conversation reads one page and a short incremental read in place of two pages. Going back to a chat
  within a few minutes reads only what came after.
- When a conversation reopens incrementally, an edit or deletion of an older message made while it was closed shows
  only after the next whole read: a reconnect, the app coming back from the background, or a return after more than
  `REOPEN_NEWER_MS`. The window is short so that this gap stays small.
- The round button lands in one tap in a conversation with long replies. Close to the end, its trip still animates.
- `apps/mobile/test/features/chat-scroll-end.test.ts` and `packages/client/test/open-chat-fast.test.ts` hold these
  rules. `CALM` and `apps/mobile/test/calm.test.ts` are unchanged.

## Addendum of 2026-12-22: changing conversation, and the list itself

People still felt a wait when they changed conversation, and when they pressed a chip over the list. A release build on
the iPhone simulator, with a server 80 ms away, showed where the time went. Between the tap and the first frame of the
conversation the phone drew things nobody was looking at.

What changed:

1. The router keeps its table of routes (`patches/expo-router@58.1.2.patch`). It built the table again on every
   navigation: about 270 routes, each with its regular expression, then sorted. It is now built once and sorted once
   for each place the person navigates from. The order is the original's.
2. The tabs, the list and the gate no longer draw again because the address or the focus changed. A leaf that draws
   nothing reads what must be known at once (`WhileOnShow`, `LendBlur`, `CameFrom`). What rests while a screen is
   covered follows `useSettledFocus`, after the slide and in a transition.
3. A conversation opens with the rows that show (`OPENING_DRAW`). The screen past each edge, the picker's faces and the
   pinned last row come once it is standing. The guided camera is mounted at its first use.
4. iOS menus on messages and on the list's rows are filled when the finger lands (`useHeldMenu`): the system reads
   their actions only as the menu opens. With a screen reader on they are filled from the start.
5. The list's rows on iOS read who is here, the clock and the channels from one place, as Android's did.
6. A chip draws its first 12 rows at once and the rest right after. The last four chips' lists stay drawn out of sight,
   with their loops at rest (`KeptLists`). A press lights the chip and shows a kept list at once (`usePressedTab`), and
   the screen catches up in a transition.
7. The parts every conversation draws run for the first time while the list is idle (`warm.ts`), so the first
   conversation after the app starts does not run them all between the tap and its screen.

Measured before and after, median in milliseconds from the tap. The Android emulator ran the ARM build translated, some
five times slower than a phone: only its difference means anything.

| | iPhone before | iPhone after | Android before | Android after |
| --- | --- | --- | --- | --- |
| Conversation opened again: its screen | 146 | 52 | 464 | 323 |
| Conversation opened again: its messages | 416 | 183 | 1,358 | 1,017 |
| Conversation opened again: longest block | 364 | 147 | 1,413 | 819 |
| First conversation after the app starts: its screen | 330 | 218 | 482 | 401 |
| Back to the list: longest block | 117 | 63 | 398 | 340 |
| Todas chosen again: its list | 130 | 18 | – | – |

These rules are held by `apps/mobile/test/chat-switch-speed.test.ts` and `apps/mobile/test/route-table.test.ts`. The
patch goes when expo-router keeps the table itself.
