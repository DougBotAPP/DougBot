# doug-0060: Animations with the Doug (launch, pull to refresh, faces, small motions)

Status: accepted (2026-11-21) · Builds on doug-0010 (the app icons), doug-0056 (the phone's glass redesign) and
doug-0055 (the web's)

## Context

The owner asked for motion that makes the apps feel premium and easier to read: the logo animating when the app
opens, a little Doug in pull to refresh, and small purposeful motions elsewhere. The redesign's rules hold: brand
colors only, performance is a hard requirement (UI-thread animations, transform and opacity only on the web, 60 fps on
a mid Android) and Reduce Motion / `prefers-reduced-motion` turns everything into a fade or nothing.

## Decision

1. **One face, numbers shared.** The Doug's eyes are the identity's (`olhosDoDoug`): two white pills whose shape says
   the face. `packages/ui/src/motion/doug-face.ts` models each eye as one stroked quadratic curve with round caps (a
   pill is a short straight stroke as wide as the pill, a smile a thin bent one, closed a flat one), with faces `idle`,
   `lookLeft`, `lookRight`, `happy`, `thinking`, `sleeping`, `surprised`, `wink`, a blink as a squash about the eye's
   middle, and face changes made behind a squash (the eye closes, the shape swaps, it opens) so nothing morphs through
   an odd shape. The still drawing comes from the drawers: `iconParts` (`doug-icons.js`) splits the official logo into
   its ground and its head without eyes, and the drawer's new `olhar: "sem-olhos"` draws the head alone without eyes.
   Both additions are opt-in; every icon the drawers already made is byte-identical.
2. **Phone: `DougFace`** (`apps/mobile/src/ui/motion/DougFace.tsx`): the still art as `SvgXml` (rasterized once), the
   eyes in a small Skia canvas whose paths, widths and squash are Reanimated values: every change runs on the UI
   thread, never a render. Idle blinks are scheduled by a timer (seconds apart) and played on the UI thread, so a
   resting face redraws nothing between blinks; it pauses off screen (`LivePause`). Doug's avatar (`AgentAvatar`) is a
   `DougFace` from 32 points up (thinking while he works); smaller (a message's 24) he stays the still logo, so a
   scrolling chat never holds a Skia canvas per row.
3. **Web: `DougFace`** (`packages/ui/src/components/DougFace.tsx`, `styles/motion.css`): the still art as images
   (generated into `motion/doug-face-art.gen.ts` by `scripts/doug-face-art.ts`), the eyes as inline SVG, blinks and
   loops as CSS on transform only.
4. **Launch** (`motion/launch.ts`, `features/launch/LaunchSplash.tsx`): the native launch image is now the green glass
   tile, empty and small (`splash-icon.png`, written by `scripts/brand-assets.ts` at `NATIVE_TILE_SCALE` of the full
   tile), so the first frame is the image. The tile pops up to its size on a spring (about 6% past it) with a soft
   lime glow; then the Doug rises into it from below until his head fills it, peeking (the official logo), blinks and
   settles. As soon as the app is ready the tile flies into the header's small logo while the stage fades into the
   home, his eyes smiling on the way; a Doug still rising finishes in the flight. Ready by the intro's end it is 0.9 s;
   ready at once, only the 0.36 s flight: **nothing waits for the intro** (the old 0.9 s minimum is gone). One UI-thread
   clock, stopped while he only idles. Without a header to land in (signed out) the tile lifts and fades. Reduced
   motion: the tile stays the image's size and the Doug fades into it. The web's boot screen (`index.html`, only shown
   when loading is slow) is the web redesign's own lighter opening (docs/adr/doug-0055-redesign-vidro.md): this
   decision leaves it to that one, so the two never draw it twice.
5. **Pull to refresh** (`motion/pull.ts`, `ui/motion/PullDoug.tsx`, wired once in `TabScreen`, so Conversas, Portal,
   Decisões and Revisão get it with no screen change): his head rides on the list's top edge and comes out from behind
   it through a soft alpha fade (`PULL_FADE`, all of him above the band, nothing at the edge): there is never a hard
   cut. He comes out only as far as the gap has room (`pullHeadTop`), so he never goes up under the top bar, and at the
   held gap he sits centered with room above and below, eyes clear of the fade. His eyes widen and look up as the pull
   goes; past the threshold he is surprised and hops when the refresh catches (the light tap there is
   `usePullRefresh`'s); reloading he looks left and right and bobs; done, he smiles and sinks back behind the edge while
   the list stays open 480 ms more for it. One Skia canvas: his eyeless head drawn once from the identity's SVG (as the
   Live Activity's faces are), the shared eyes over it, the fade as a gradient mask. iOS only: the wheel goes clear.
   Android's list doesn't overscroll, so its system wheel stays, tinted lime.
6. **Small motions** (`motion/micro.ts`): the tab bar's one glass pill slides between tabs on a spring and the chosen
   glyph pops; a glass card inside a `PressScale` brightens its rim while pressed (`PressDepth` context, no call-site
   change); the send button pops where it is after a send (1 → 1.12 → 1 in about 220 ms, the arrow never moves) with a soft lime glow that swells and fades, then gives way as before (Reduce Motion: the glow's fade alone); new messages rise
   10 points over 220 ms (only ones that arrive); the approve check draws itself, with a little lime confetti only on
   sensitive approvals (merge, deploy, rollback, release, publish, payment, read from the tool's name); a success toast
   nods; skeletons get one silver sheen crossing the whole list; the home widgets' jiggle swings on a sine; empty states
   show the Doug's face (asleep on Decisões' "Nada esperando você", the default agent of `EmptyState` is the Doug).

## Consequences

- No new dependency: Skia, Reanimated and Gesture Handler were already in the app; the web art adds about 1.7 KB gzip.
- The native launch image changed: it shows in a new native build. A JS-only update over an old build would show the
  old image for its first frame.
- Previews of every animation, rendered frame by frame from these functions over the approved mock screens, are made
  by `render-previews.ts` in the redesign mocks' `animacoes/` folder.

## Addendum 2026-11-24: the tab bar's light and its "+"

The phone's tab bar takes two motions from a bottom-navigation study the owner chose:

- **The light.** The chosen tab is no longer a sliding glass pill but a short line on the bar's top edge with a soft
  round glow around it, a radial gradient with no edge that spills a little over the bar's top (`TAB_LIGHT`, `tabLightCenter` in `motion/micro.ts`, drawn by `ui/motion/TabLight.tsx`). Its two
  ends ride two springs, the front one quick and the back one slow, so it stretches toward the tab it goes to and
  gathers there; transform only. The chosen glyph rises 7 points and its word fades in under it: only the chosen tab
  shows its word, the others are glyphs (each keeps its name for screen readers). Reduced motion: the light fades
  across and the word fades.
- **The "+".** After the five places, past a thin rule, a 48 round iridescent "+" (the bar's main action, 8 from its
  edge). A tap grows the bar itself up into the Create panel (`CREATE_SPRING`), the corners going from the bar's half
  height to 28, the screen dimmed behind it; the "+" turns into an "×" and its colors a half turn, the tabs fade, and
  the title and tiles come in one after the other (`createTileIn`, `CREATE_STAGGER`, `CREATE_RISE`). The tiles are a
  conversation (opening "New", which still holds everything to start) and up to three of task, routine, channel and
  agent this person may start, with "New"'s own words and colors (`useCreatePanel` in `features/new/useCreateTiles.ts`).
  A tap outside, the "×", Android's back or a tile puts it away. "New" left the top bar, since the bar's "+" replaces it.

## Addendum 2026-11-26: no tab pill, no tab light

The tab bar is the system's again (docs/adr/doug-0070-native-chrome.md), so item 6's sliding pill and glyph pop and
the 2026-11-24 addendum's light are gone with it (`tabPillX`, `TAB_PILL_SPRING`, `TAB_LIGHT`, `tabLightCenter`,
`TabLight`). The bar's "+" and its Create panel go too (`CREATE_SPRING`, `createTileIn`, `useCreatePanel`): the system's
bar holds no button of ours, so "New" is the "+" on the tab roots' top bar again, beside the person's face. The other
small motions stay.
