# doug-0223: The app costs nothing while nothing happens, and little when something does

Status: accepted, 2026-12-23. This instance's own. Amends the breath and the live faces of
[doug-0083](doug-0083-bot-alive.md) and [doug-0084](doug-0084-avatar-motion.md), and extends
[0228](0228-quiet-when-nobody-looks.md), which only covered a window nobody looks at.

## Context

People reported the web and the desktop apps as heavy and slow as a whole, in every look. Measured on one build with one
set of data (Chrome with software rendering, including the graphics process in total CPU time):

- **A still window was drawn 60 times a second.** Every robot breathes forever, and one moving pixel makes the browser
  compose the whole window. A conversation nobody touched used 80% of a core, 71 of it drawing. With nothing moving the
  same window used under 2%. The glass was not the cause: without any blur the figure was the same.
- **Switching conversations restyled about 10,000 elements.** Some 60 `:has()` rules ended in a step with no name
  (`~ *`, `~ :not(.x)`), and a browser answers a change near one by restyling every neighbour with all it holds.
- **Every conversation was drawn again on each visit.**

## Decision

1. **At rest nothing moves on its own.** A robot at rest breathes once when the pointer enters. A still portrait
   waits until its box is near the viewport, with the same face in SVG while it waits. Small working faces also use portraits.
   Large working faces and explicitly live previews keep the animation budget of 4 glass and 12 live in all.
   The empty composer keeps a steady caret on browsers that support it. Typing restores the system blink.
2. **What repeats moves on one beat.** An endless animation of 600 ms or more plays in steps of 100 ms, all started on
   the same grid (`packages/ui/src/motion/beat.ts`). Periods, delays and the pixel spinner follow that grid too,
   so loops stay in step. The typing dots pass the highlight every four beats. The bot, badge, task and stop
   button move just once at the start of work. Direct feedback such as hover and transitions keeps the full rate.
3. **A `:has()` rule names what it reaches.** The step after a sibling has a class, or the value goes down as a custom
   property from the parent. `apps/web/test/has-cost-css.test.ts` reads every stylesheet and refuses the rest.
4. **The last conversations stay drawn, hidden** (`chat/channel-keep-alive.tsx`), six at most. A search in the page for
   what is on screen goes through `onScreen` (`chat/on-screen.ts`), which leaves the hidden ones out.
5. **A poll slows down when it finds nothing**: the list of tasks asks every 3 s while there is one, and every 15 s
   while there is none (`taskManagerPoll`).
6. **What the server reads often has its index**: the wallet's charges by batch (`wallet_charges_batch_index`).
7. **The first screen comes in one go.** Its code was some 250 small files, found one import after another. What only
   signed-in pages import of it is now three (`shell`, `sidebar`, `chat`, `apps/web/vite-first-screen.ts`), all its
   files are asked for as index.html is read (`vite-route-preload.ts`), a direct conversation's messages leave as soon as
   the boot says which it is, and a page whose code is here draws with no skeleton first (`lib/ready-lazy.ts`): React
   holds a skeleton it has shown for 300 ms. Small shared helpers travel together, separate from the conversation.
   Critical CSS now reserves the dock, chat and composer at their final sizes. The placeholder leaves on the
   first frame with real content. The 3D kit loads on demand. The build checks the entry size and refuses cycles through the first screen.

## Consequences

- Robots at rest look the same and no longer breathe for as long as the page is open. The motion of work is visibly in
  steps when looked at closely.
- Six conversations stay in memory, close to what the page used before after the same visits.
- The processor time of the software renderer cannot predict utilization on a physical GPU.
- The limits are physical from there: a frame is 16.6 ms on a 60 Hz screen, and a request costs the distance to the
  server.
