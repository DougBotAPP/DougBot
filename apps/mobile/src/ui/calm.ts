/**
 * The phone app keeps still and solid (docs/adr/doug-0147-mobile-stability-first.md): no decorative motion, no
 * looping marks, no live shaders, no blur or Liquid Glass of our own. iOS killed the app (0x8BADF00D, scene-update
 * watchdog) while it went to the background on a hot phone: the main thread waited past 10 s to collect the layers'
 * backing stores. Every animation, loop and blur kept drawing and adds to that work; a still app is lighter, faster
 * and doesn't get killed. Every moving or translucent part reads this (through `reducedMotion`, `useStillMotion`,
 * `useReducedTransparency`, `Glass`, the clocks), so turning it off brings the design back in one place.
 */
export const CALM = true;

/** Even with a visible avatar, the shared clock must stop before the app leaves the foreground. */
export const botClockRuns = (hasActive: boolean, appActive: boolean, calm: boolean = CALM) =>
  hasActive && appActive && !calm;
