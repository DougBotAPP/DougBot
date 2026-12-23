# doug-0223: The app costs nothing while nothing happens, and little when something does

Status: accepted, 2026-12-23. This instance's own. Amends the breath and the live faces of
[doug-0083](doug-0083-bot-alive.md) and [doug-0084](doug-0084-avatar-motion.md), and extends
[0228](0228-quiet-when-nobody-looks.md), which only covered a window nobody looks at.

## Context

People reported the web and the desktop apps as heavy and slow as a whole, in every look. Measured on one build with one
set of data (Chrome with no graphics card, so the GPU process's CPU stands for the card's work):

- **A still window was drawn 60 times a second.** Every robot breathes forever, and one moving pixel makes the browser
  compose the whole window. A conversation nobody touched used 80% of a core, 71 of it drawing. With nothing moving the
  same window used under 2%. The glass was not the cause: without any blur the figure was the same.
- **Switching conversations restyled about 10,000 elements.** Some 60 `:has()` rules ended in a step with no name
  (`~ *`, `~ :not(.x)`), and a browser answers a change near one by restyling every neighbour with all it holds.
- **Every conversation was drawn again on each visit.**

## Decision

1. **At rest nothing moves on its own.** A robot at rest is a still picture and breathes once when it arrives, and
   again only under the pointer. Only an agent at work draws live, at most 4 glass and 12 in all, on every platform.
   The small faces draw 15 times a second, and the drawer sleeps until the next one is due.
2. **What repeats moves on one beat.** An endless animation of 600 ms or more plays in steps of 100 ms, all started on
   the same grid (`packages/ui/src/motion/beat.ts`), so ten things at work cost the frames of one. The pixel spinner
   follows the same grid. Transitions and one-off animations keep the screen's full rate: they are what a hand feels.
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
   holds a skeleton it has shown for 300 ms. Visitors' pages weigh what they did, and the build refuses files that
   import each other.

## Consequences

- Robots at rest look the same and no longer breathe for as long as the page is open. The motion of work is visibly in
  steps when looked at closely.
- Six conversations stay in memory, close to what the page used before after the same visits.
- A machine with a graphics card gains on the card what these figures show on the processor; that was not measured here.
- The limits are physical from there: a frame is 16.6 ms on a 60 Hz screen, and a request costs the distance to the
  server.
