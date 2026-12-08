/**
 * Going to the latest message (the round button, a send) and landing there, kept pure so it can be tested
 * (docs/adr/doug-0154-mobile-chat-fast-scroll.md).
 *
 * The list guesses the height of a row it hasn't drawn yet. An animated scroll to the end aims at that guess; on its way
 * it draws the tall replies it passes, the end moves past where it aimed, and the list gives the scroll up after a few
 * checks and stops following the end: the person was left mid-conversation with the button back, tapping it again. So
 * a far trip goes without animation, and for a short while after it every growth of the content or the list's frame
 * takes the list to the end again, until it rests there or the person takes the list in hand.
 */

/** Farther than this many screens from the end, the trip goes without animation. */
export const JUMP_SCREENS = 2;
/** How long rows measured after the trip keep taking the list back to the end (ms). */
export const LANDING_MS = 800;
/** This close to the end (points) the list has landed: the button goes and what was below counts as seen. */
export const LANDED_PX = 24;

/** Where the list stands, as its state says it. */
export interface EndMetrics {
  /** Distance to the end of the content, the trailing inset included. */
  distanceFromEnd: number;
  /** The list's visible height. */
  scrollLength: number;
  /** Rows between what is drawn and the end that were never measured: their heights are guesses. */
  unmeasuredAhead: boolean;
}

/** Whether a trip to the end may animate: close, over rows whose heights are known. */
export function animatesToEnd(m: EndMetrics): boolean {
  return !m.unmeasuredAhead && m.distanceFromEnd <= JUMP_SCREENS * Math.max(1, m.scrollLength);
}

/** Whether the list rests at its end. */
export const landedAt = (distanceFromEnd: number) => distanceFromEnd <= LANDED_PX;

/** The keys after the last row on screen whose height the list has not measured. */
export function unmeasuredAfter(keys: readonly string[], end: number, sizes: ReadonlyMap<string, number>): boolean {
  for (let i = Math.max(0, end + 1); i < keys.length; i++) if (!sizes.has(keys[i] as string)) return true;
  return false;
}

/**
 * The composer's box was laid out. The list is taken to its end when it follows the end and the box first measured
 * (the last message would otherwise start under it) or grew.
 */
export function composerRepins(previous: number, height: number, following: boolean): boolean {
  if (!following) return false;
  return previous === 0 ? height > 0 : height > previous + 0.5;
}

export interface EndLandingDeps {
  /** The list's state now, or null before it is placed. */
  metrics: () => EndMetrics | null;
  scrollToEnd: (animated: boolean) => void;
  /** Landed at the end: the screen counts what was below as seen. Said once per trip. */
  landed: () => void;
  now?: () => number;
  /** Runs `fn` on the next frame (the list's props of the render that cleared a hold are in by then). */
  frame?: (fn: () => void) => void;
}

export interface EndLanding {
  /** Goes to the end: at once when far (or over rows not measured), animated when close. */
  start(): void;
  /** The content or the list's frame changed size: back to the end while a trip lands. */
  grew(): void;
  /** The list scrolled (its own trip, or anything else): a trip that reached the end says so. */
  scrolled(): void;
  /** The person took the list: the trip ends where it is. */
  cancel(): void;
  /** A trip is landing now. */
  landing(): boolean;
}

export function createEndLanding(deps: EndLandingDeps): EndLanding {
  const now = deps.now ?? Date.now;
  const frame = deps.frame ?? ((fn: () => void) => void requestAnimationFrame(fn));
  let until = 0;
  let trip = 0;
  let saidLanded = true;

  const active = () => until > now();
  const settle = (m: EndMetrics | null) => {
    if (saidLanded || !m || !landedAt(m.distanceFromEnd)) return;
    saidLanded = true;
    deps.landed();
  };

  return {
    start() {
      const mine = ++trip;
      until = now() + LANDING_MS;
      saidLanded = false;
      frame(() => {
        if (mine !== trip || !active()) return;
        const m = deps.metrics();
        if (m && landedAt(m.distanceFromEnd)) return settle(m);
        deps.scrollToEnd(m ? animatesToEnd(m) : false);
        settle(deps.metrics());
      });
    },
    grew() {
      if (!active()) return;
      const m = deps.metrics();
      if (!m) return;
      if (!landedAt(m.distanceFromEnd)) deps.scrollToEnd(false);
      settle(deps.metrics());
    },
    scrolled() {
      if (saidLanded) return;
      settle(deps.metrics());
    },
    cancel() {
      trip++;
      until = 0;
      saidLanded = true;
    },
    landing: active,
  };
}

/**
 * The value handed to the list as `extraData`: the one it was before while every value in it is the same, so the
 * list redraws its rows only when something they show changed, never because a callback was made anew.
 */
export function keepRowData<T extends Record<string, unknown>>(previous: T | null, next: T): T {
  if (!previous) return next;
  const keys = Object.keys(next);
  if (keys.length !== Object.keys(previous).length) return next;
  for (const k of keys) if (!Object.is(previous[k], next[k])) return next;
  return previous;
}
