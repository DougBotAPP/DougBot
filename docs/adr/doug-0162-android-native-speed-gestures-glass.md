# ADR doug-0162: Android at native speed, with native gestures and glass

- Status: Accepted
- Date: 2026-12-08
- Amends: docs/adr/doug-0147-mobile-stability-first.md (on Android)

## Context

On Android phones with 12 GB of RAM the app still froze: taps landed late, lists stuttered and screens snapped instead
of moving. The causes, measured on device:

- every `SecureStore` read crossed the native bridge again, uncached, on hot paths (session, server, preferences);
- each list row kept its own timer for relative times and built its own maps of the directory;
- the notice island polled every 250 ms even when idle;
- the Chats list rendered every row, unvirtualized;
- the background stage was a full-screen SVG redrawn on the JS thread, and every avatar parsed its own `SvgXml`;
- there was no interactive edge swipe back, and every screen change was the 150 ms fade `CALM` forces;
- the glass was opaque, so Android lost the depth iOS has;
- presses, sheets and menus snapped in 0 ms under `CALM`, and the sheet's drag ran on the JS thread (`PanResponder`).

`CALM` (doug-0147) was the right call for iOS's suspend watchdog; on Android it took away the motion that tells a hand a
touch landed, without the watchdog it was there for.

## Decision

Android gets native speed, gestures and glass; `CALM = true` stays and keeps protecting iOS.

1. **Less work on the JS thread.** `SecureStore` behind an in-memory cache with serialized async write-behind; one
   shared clock for every row's relative time and a cached directory; the island's tick runs only while it shows
   something.
2. **Native navigation.** A UI-thread edge `SwipeBackHost` for the interactive swipe back, `ios_from_right` transitions
   and Android's Predictive Back.
3. **GPU glass.** A sibling `BlurTargetView` with `dimezisBlurViewSdk31Plus` on Android 12 and later, and the tab bar
   as a floating glass pill.
4. **Native drawing.** The background stage as a Kotlin canvas on the GPU (`AndroidStage`); Chats virtualized with
   `LegendList`; avatars drawn once into a Skia bitmap cache; a chat opens from its cache at once and the keyboard
   dismisses interactively.
5. **Tactile gestures.** On Android, unless the system's Reduce Motion is on (`useLightMotion`), presses
   (`PressScale`), sheets (`Sheet`) and menus (`FloatingMenu`) spring with `ReduceMotion.Never` and `mass: 1`. The
   sheet's drag runs on the UI thread (`Gesture.Pan`, `scheduleOnRN`), closes on 90 points or a flick past 850 pt/s,
   resists upward (`sheetDrag`) and springs back; it draws a lit top edge instead of an offscreen shadow, as native
   form sheets do (`SheetSurface`). A swipe row takes the swipe only past 14 points sideways, so vertical scrolls and
   the edge swipe back keep theirs. The pull to refresh ticks a selection haptic when its reload ends.
6. **A leaner release build.** `plugins/with-android-performance.js` turns on R8 minification and resource shrinking,
   marks the window hardware accelerated and keeps the app's and the blur view's classes through R8.

## Consequences

- iOS is unchanged: every Android branch checks `Platform.OS`, and `CALM` still holds there
  (`apps/mobile/test/calm.test.ts`).
- The rules are held by tests: `apps/mobile/test/android-gestures-tactile.test.ts`,
  `apps/mobile/test/android-performance-plugin.test.ts`, `apps/mobile/test/features/mobile-glass-ui.test.ts` and
  `apps/mobile/test/worklets-invariants.test.ts`.
- A class reached only by reflection outside the kept packages can break under R8; it gets a keep rule in the plugin.
- React Native Gesture Handler 3's swipeable exposes only its horizontal activation offset (`dragOffsetFromLeft`,
  `dragOffsetFromRight`), not a vertical fail offset; the wider horizontal slop does that job.

## Addendum (2026-12-08 — Scroll Telemetry, Build 42)

Real-device testing of Build 42 showed idle frames drop from ~160 to 0 and RAM drop from 646 MB to 432 MB, while
scroll frame times regressed from 77 ms (87% janky) to ~100 ms (100% janky). Mounting 5–6 live
`dimezisBlurViewSdk31Plus` `BlurView`s forced `eightbitlab.BlurView` to re-record the full `BlurTargetView` view tree
on every scroll frame. `ANDROID_LIVE_BLUR = false` now gates live per-frame blur off over scrolling lists so Android
chrome uses translucent frosted fills with directional specular bevels (`0 ms/frame`), while `BlurTargetView` wiring
remains intact for tests and future opt-in.
