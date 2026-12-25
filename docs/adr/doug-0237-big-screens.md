# doug-0237: Each big screen is used its own way

Status: accepted, 2026-12-24. This instance's own. Completes [0035](0035-mobile-app.md): the phone app on an iPad and on
an iPhone Duo.
Code (`apps/mobile`): `src/ui/pane-layout.ts`, `src/ui/pane.tsx`, `src/ui/PaneGrid.tsx`, `src/ui/device.ts`,
`src/features/wide/*`, `src/features/shell/tab-chrome.ts`, `src/features/review/ReviewPages.tsx`, `src/lib/orientation.ts`,
`modules/doug-fold`, `modules/desk-keys`.

## Context

The app was a phone's on every screen: an iPad ran it as an iPhone's window, and an iPhone Duo open would have stretched
one column over two displays' width. An iPad is used at a desk, with a keyboard and more than one thing in sight. An
iPhone Duo is opened and closed many times in a conversation, held by both sides, with a fold in the middle.

## Decision

1. **Three forms, decided in one pure place** (`formOf`, `shellOf`), by the room the window has before the device's
   name. An iPad in a narrow split, an iPhone Duo folded and one open upright are a phone. Android is always a phone.
2. **An iPad is a desk.** The places stand in a rail at the left with search, usage, notices and the person's face.
   Conversas keeps its list beside the conversation, the open one marked, and the list can be put away. The other places
   have all the width, their cards in columns. Each place is found as it was left, the page open on it included.
   ⌘1 to ⌘4, ⌘K, ⌘N and ⌘\ work and the system lists them while ⌘ is held.
3. **An iPhone Duo open is a book.** The left page is the app as in the hand, its bar under the left thumb. What it opens
   stands on the right page, which stays while the left one changes place. Nothing pressable lies across the fold.
   Folding or unfolding keeps what is open, since both sides are one navigation state.
4. **A page says what room it wants** (`rooms.ts`): both pages (`SPREAD`: boards, canvases, a review), the page it has
   (`FULL`), or, when not named, a column of reading in its middle.
5. **A screen lays itself out by its room, never by the window** (`usePane`). `test/big-screens.test.ts` holds it, with
   the few files that do mean the window named in it.
6. **What is reviewed stays in sight** beside its notes and the decision wherever there are two pages (`ReviewPages`).
7. A sheet is a card in the middle on an iPad, on the page it was opened from on an iPhone Duo.
8. **Lying, an iPhone Duo keeps the clock and a page's buttons along the top** (`useLevelBars`,
   `modules/doug-fold/ios/DougLevelBars.m`). Left alone, iOS stands them in a column over the page. Closed and upright,
   that column is the phone's own, under its camera, and Apple asks an app to use the room to its left: every page
   stands there (`ClearSide`, `sideOf`), the system's bars find their own place in it, and only the ground goes under.
9. **An iPhone Duo turns with the hand**, open or closed (`src/lib/orientation.ts`). A closed one held upright by the
   app stays so after the unfolding, whatever is asked for then, and the book would never show.

## Consequences

- `supportsTablet` is on, so the App Store asks for iPad screenshots, and an app that shipped for iPad can't stop.
- `modules/doug-fold` and `modules/desk-keys` are native: this needs a new build, an update over the air is not enough.
- A new screen that isn't named in `rooms.ts` gets the reading column, right for a page of words or settings.
- The harness draws every form in a browser (`harness/README.md`), with the system's own sheets drawn by its stand-ins.
  What only the system draws (its form sheets, the fold's posture, the keyboard's list) is looked at on a simulator.
