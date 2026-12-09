/**
 * Light motion's numbers (docs/adr/doug-0147-mobile-stability-first.md, addendum 2026-12-07). The phone keeps still
 * and solid (`CALM`), with a short list of exceptions that cost almost nothing and never run while the app leaves the
 * screen: one-shot entrances (opacity and a small rise, never a blur, a shader or a layout change), the header logo
 * waking when the person comes back, the few marks that loop while an agent works (the hopping Doug, the typing
 * dots, the recording bars, the stop square's breath), and what a tap opens or closes (a fade, and a spring for what
 * moves to make room), each on the UI thread.
 */
export const LIGHT = {
  /** Ease out for everything that arrives: fast at first, settling softly. */
  ease: [0.23, 1, 0.32, 1] as const,
  /** An entrance's length, and its rise in points. */
  enterMs: 280,
  rise: 10,
  /** Between one block of a screen and the next as they come in. */
  staggerMs: 60,
  /** Blocks past this one come in with the last, so a long page doesn't keep arriving. */
  staggered: 3,
  /** With the system's Reduce Motion: a plain fade, shorter, with no rise. */
  fadeMs: 160,
  /** The logo waking when the person comes back: from this scale to 1. */
  wakeFrom: 0.86,
  wakeMs: 420,
  /** Two entrances closer than this are one (the splash's exit and `markLaunched` both ask). */
  replayGapMs: 1500,
  /** A screen hidden for its entrance shows anyway past this, should the entrance never be asked for. */
  hiddenAtMostMs: 5000,
  /**
   * Opening and closing (addendum 2026-12-09): what a tap shows fades in, what it hides fades out a little faster, and
   * what moves to make room glides on one spring, close to iOS's own "snappy" (a response near 0.3 s, a damping ratio
   * near 0.86: fast at first, a soft landing, no bounce to watch). It settles in about 350 ms.
   */
  openInMs: 180,
  openOutMs: 120,
  openSpring: { damping: 36, stiffness: 440, mass: 1 },
} as const;

/** A spring's damping ratio: under 1 it overshoots, the further under the more it bounces. */
export function dampingRatio(spring: { damping: number; stiffness: number; mass: number }): number {
  return spring.damping / (2 * Math.sqrt(spring.stiffness * spring.mass));
}

/** When a block of a screen starts coming in. */
export function entranceDelay(index: number): number {
  return Math.min(Math.max(0, index), LIGHT.staggered) * LIGHT.staggerMs;
}

/**
 * Whether a looping mark moves: only while it is asked to, the person allows motion, its screen is on show and the
 * app is active. "Inactive" (a call, Control Center, the app switcher, the moment before suspending) stops it as the
 * background does: iOS collects the layers' backing stores as the app leaves, and nothing of ours may be drawing then.
 */
export function loopRuns(at: { moving: boolean; light: boolean; paused: boolean; appActive: boolean }): boolean {
  return at.moving && at.light && !at.paused && at.appActive;
}

/** Whether a new entrance replaces the last one, or is the same asking twice. */
export function entranceIsNew(lastAt: number, now: number): boolean {
  return lastAt <= 0 || now - lastAt >= LIGHT.replayGapMs;
}
