# ADR doug-0147: The phone app keeps still and solid

- Status: Accepted
- Date: 2026-12-07
- Amends: docs/adr/doug-0060-animations.md, docs/adr/doug-0083-bot-alive.md (on the phone)

## Context

The iPhone app (TestFlight 1.0.1, build 81) was killed by iOS on an iPhone 13 Pro while it went to the background:
`0x8BADF00D`, "scene-update watchdog transgression … exhausted real (wall clock) time allowance of 10.00 seconds",
thermal state "serious". The main thread sat in `-[UIWindowScene _prepareForSuspend]` →
`CABackingStoreCollect`, waiting on a Core Animation lock while the app's own CPU time in those 10 s was under one
second. The person saw "DougBot falhou".

Every decorative animation, looping mark, live Skia shader and blur or Liquid Glass view of our own keeps the render
pipeline and the GPU busy, warms the phone and adds layers iOS must collect before it suspends the app. An earlier fix
(`useLoop`, `apps/mobile/src/agent/loop.ts`) already moved the looping marks off React renders for the same watchdog.

The owner's call: a stable, light and fast app comes before animation and design.

## Decision

1. One switch, `CALM` in `apps/mobile/src/ui/calm.ts`, on. Every moving or translucent part already had a still or
   solid branch for the system's Reduce Motion and Reduce Transparency; `CALM` turns those branches on for everyone:
   - the theme's `reducedMotion` is always true (`useReducedMotionSetting`, `makeTheme`), so springs, pops, the send
     button's shockwave, the dictation bridge shader, the live bot avatars, skeleton pulses, sheens, orbits and the
     launch and workspace-switch walks keep still, and `useStillMotion` is always still;
   - Reanimated's own default is `ReduceMotion.Always` (`ReducedMotionConfig` in `AppProviders`): every `withTiming`,
     `withSpring`, `withRepeat` and layout animation ends at its target at once, including any that forgot to read the
     theme;
   - the shared clocks never run: `useLoop`, `useFrameTime` and the bot clock (`bot-clock.tsx`);
   - after a send the button gives way at once (`useSendPop`), with no pop to hold for;
   - `Glass` draws its opaque surface on iOS as it does on Android, and `useReducedTransparency` (with the island's
     copy) is always true: no `BlurView` or `GlassView` of our own.
2. The system's own chrome stays: native navigation transitions, the native tab bar and headers, sheets and alerts are
   UIKit's and cheap.
3. Bringing motion back is turning `CALM` off, and only after the watchdog is understood and measured on a hot phone.
