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

## Addendum 2026-11-29: the Doug walks into his tile, and the workspace switch says so

The owner asked for the switch between workspaces to say "Switching workspace" while it loads, and for better
openings. Chosen over prototypes made from the identity's own art:

- **The opening** (`packages/ui/src/motion/doug-walk.ts`, pure functions of the time in the tile's own units): the
  tile pops; the old logo (his head upright, the app icon's front pose) walks in from the left in small rocking hops,
  crouches, jumps into the tile, lands with a squash and smiling eyes, then comes closer and turns into the official
  logo (the peek pose). Outside the tile he is the green glass head; the part of him over the tile is black (a clip by
  the tile, not a timed fade: the owner found a timed change slow). In the animated logo he is `BLEED` (14%) bigger
  than the still icon so the tile always crops him, and no motion lifts him past that (a lime strip showed under him
  when an easing overshot; `packages/ui/test/doug-walk.test.ts` holds it). Waiting, he looks around, blinks and hops a
  little.
- **The switch** loops: back to his whole self, a hop out to the right and a walk off, the tile turning like a door,
  a walk in from the left, a hop in, closer again; with "Switching workspace…" and "Opening <name>".
- **Nothing waits for it** (§4 still holds): when the host is ready he flies into his place (`WALK.fly`) and the tile
  lifts and fades (`WALK.exit`). Reduced motion: the logo fades in and out.
- **Drawing** (`motion/doug-stage.ts`): one framework-free SVG renderer, mounted by the web's `DougStage`
  (`packages/ui`) and by the desktop's cover, so both play the same frames. The web's boot screen and the switch's
  curtain are `apps/web/src/components/DougScreens.tsx` (`BootSplash`, `WorkspaceSwitch`): the curtain starts on any
  move from one workspace to another, stays at least 1.1 s, and goes on in a page that loaded for a switch (another
  account: `lib/workspace-switch.ts`, a note in `sessionStore` that `index.html` reads too). The desktop's cover plays
  the opening, and the switch when the site said one loads (`this_mac` `coverNote`, `cover::note`; its way out is then
  `FADE_LONG`, the flight and the lift).
- The phone's launch (§4) keeps its own timeline for now; moving it to `doug-walk` is the next step.

## Addendum 2026-11-30: the Doug in more places

The owner approved eight small scenes from prototypes, all in `packages/ui/src/motion/doug-scenes.ts` (pure functions
of the time, held by `packages/ui/test/doug-scenes.test.ts`) and drawn by `components/DougScenes.tsx` with the one head
renderer `createDougHead` (`motion/doug-stage.ts`): green glass outside a tile, black in one, the logo's bigger
cropped self in a tile, transform and opacity only, one still frame with reduced motion.

- **No connection** (`DougNap`, the web's `ErrorScreen` when the server doesn't answer): asleep in his dimmed tile with
  lime "z"s; when the health check answers he wakes surprised, hops (within the bleed) and smiles, "Connected again",
  and the page loads again `BACK_SHOWN_MS` later (`useServerBack`'s `onBack`). The desktop's cover shows the "z"s
  while its server can't be reached (`data-asleep`, CSS only).
- **An empty place** (`DougPeek`, `EmptyState` with the Doug as its agent): his head over a ledge, asleep, rising a
  little to follow the pointer while it moves. Another agent's look keeps its sticker.
- **The Doug at work** (`DougWalker`): in his live row before any word arrives, a little Doug walking.
- **A page not found** (`DougLost`, the root's `NotFound`): he walks in, looks both ways, a "?", walks off, again later.
- **A workspace made** (`DougReady`, over the workspace the onboarding opens: `showWorkspaceReady`): he rises into his
  tile, the tile turns into the workspace's logo (or initial), lime confetti, "<name> is ready".
- **A task done on a board** (`DougCheer`, a board card whose `done` turns true, here or live): he rises from the
  card's bottom edge in its corner, smiles and sinks back.
- **Signing out** (`DougBye`, `useSignOut`): the opening backwards over the app, "See you soon"; the sign-in opens
  under it at once (nothing waits for him).
- **A new version** (`DougSide`, the update card): he rises over the card's top edge, surprised, then looks at Reload.

The moments over the whole app (a workspace made, signing out) are `apps/web/src/lib/doug-moments.ts`, drawn by
`DougMoments` beside the switch's curtain at the root.

### Second batch (same day)

Approved from prototypes after the first: the run that failed was left out.

- **The opening lands on the sidebar's logo** (`Landing`, `LAND_MS` in `doug-walk.ts`; `DougStage`'s `landOn`): the
  routes' pending screen only holds the opening (`BootSplash`), played by one curtain at the root (`BootCurtain`), so
  when the page is ready the tile flies onto `.sidebar__assina .ac-logo__mark` and shrinks to it whole while the ground
  thins; with no sidebar it lifts and fades as before.
- **The theme turning** (`DougTheme`, `themeFrame`; `theme.tsx` on the person's own choice): a floating tile turns from
  the day's green glass to the night's ground (`DOUG_NIGHT_URI`, the app icons' night stage), his eyes shut at the
  switch. It leaves the page usable (`MomentFloat`).
- **An approval** (`DougApprove`, `approveFrame`; `RequestCard`'s `peek` from `ApprovalAsk`): on a card that was
  waiting when it showed, he peeks over its top edge looking at its buttons; approved he smiles and hops, with lime
  confetti only for a sensitive action (`importantApproval`, `micro.ts`); then he sinks back.
- **An app connected** (`DougPlug`, `plugFrame`; `ConnectedDone`'s `logo`): he pulls a lime cable into the app's
  official tile, which lights as it plugs in.
- **An agent made** (`DougCarry`, `carryFrame`; `showAgentMade` from both ways of making one): he carries its avatar
  in its color over his head and sets it down, "<name> joined the team", floating over the page.
- **A search with no result** (`DougSearch`, `searchFrame`; Busca and its panel): he looks around with a lime lens and
  shrugs.
- **A file dragged over the Drive** (`DougPeek alert`): he peeks over a ledge, surprised, his eyes on the file
  (`dragover`). The catch after the drop was left out: the drop area goes the moment the file lands.
- **Away** (`SidebarMark` in `Sidebar.tsx`, `DougNap` with `awake`): the sidebar signature's Doug sleeps with "z"s
  while the person is away and wakes when they're back, then the still logo again (no clock while nothing happens).
  The person's own photo is never the Doug, so his is the sidebar's.
- **A message sent** (`Composer`'s `data-sent`, `motion.css`): the send button pops where it is with a soft lime glow.
- **"Go to…"** (`DougSeek` in `CommandPalette`, where the magnifier was): his eyes follow what is typed, then the row
  chosen with the arrows.
