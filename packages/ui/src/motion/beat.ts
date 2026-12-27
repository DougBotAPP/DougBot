/**
 * One beat for every endless loop on the page (docs/adr/doug-0223-quiet-at-rest.md). A dot that pulses, a face that
 * bobs at work, a bar that sweeps: each CSS loop made the browser draw the window on every frame of the screen, 60 to
 * 120 times a second, for as long as an agent worked, and loops out of step added up. Here each one moves in steps of
 * `BEAT_MS`, on the same clock, so all of them together draw the window ten times a second.
 *
 * It listens for the loops as they start: a new one anywhere is held to the beat with nothing to remember. Direct feedback
 * (a hover, an entrance, a dialog) stays as smooth as the screen.
 */

/** Between two steps: 6 frames of a 60 Hz screen, 12 of a 120 Hz one. */
export const BEAT_MS = 100;
/** A loop shorter than this is a shake (the widgets being arranged), not a pulse: in steps it would lose its shape. */
export const SHORTEST_LOOP_MS = 600;

/** How many steps one turn of a loop takes. */
export const stepsOf = (durationMs: number, interval = BEAT_MS) => Math.max(2, Math.round(durationMs / interval));

// These accents now play once at the start of work. Keep their old cadence, even on a 120 Hz display.
const workAccents = new Set([
  "db-corpo",
  "db-bolha",
  "vd-step-beat",
  "vd-now-pulse",
  "ac-pixstop-breathe",
  "calm-typing-hop",
]);

/**
 * Strictly-finite one-shot UI animations (`iterations !== Infinity`, not in `workAccents`).
 * Skipping `target.getAnimations()` on these avoids synchronous style recalculations on ~80-90% of `animationstart` events.
 */
export const KNOWN_FINITE = new Set([
  "ac-after-skeleton",
  "ac-appup-rim",
  "ac-avatar-in",
  "ac-check-draw",
  "ac-check-pop",
  "ac-chip-in",
  "ac-consult-in",
  "ac-dialog-in",
  "ac-dialog-out",
  "ac-fade-in",
  "ac-fade-out",
  "ac-fade-up",
  "ac-hosting-hop",
  "ac-mark-in",
  "ac-mo-fade",
  "ac-mo-in",
  "ac-msg-enter",
  "ac-msg-sent",
  "ac-note-tip-in",
  "ac-pill-in",
  "ac-pixdone-pop",
  "ac-place-in",
  "ac-pop-down",
  "ac-pop-left",
  "ac-pop-out",
  "ac-pop-right",
  "ac-pop-up",
  "ac-rise",
  "ac-scroll-fade",
  "ac-sheet-down",
  "ac-sheet-up",
  "ac-skeleton-sweep",
  "ac-slide-nudge",
  "ac-tab-in",
  "ac-tip-in",
  "ac-token-in",
  "ac-tools-swap",
  "ac-turn-in",
  "ac-turn-out",
  "ac-typing-pop",
  "db-boot-words",
  "db-face-open",
  "db-pronto",
  "db-respira",
  "db-send-a",
  "db-send-b",
  "db-send-glow-a",
  "db-send-glow-b",
  "msg-focus",
  "ni-fade",
  "ni-in",
  "ni-out",
  "page-in",
  "rq-answer-in",
  "rq-flash",
  "sidebar-bump",
  "sidebar-row-in",
  "thread-panel-in",
  "vd-badge-pop",
  "vd-boot-name",
  "vd-dialog-in",
  "vd-grow",
  "vd-inl-in",
  "vd-page-in",
  "vd-panel-in",
  "vd-rail-in",
  "vd-row-in",
  "vd-side-in",
  "vd-swap-in",
  "vd-toast-timer",
  "wg-arr-in",
  "wg-flash",
  "wg-in",
]);

/** Holds one loop or work accent to the beat. */
export function keepToBeat(animation: Animation): boolean {
  const effect = animation.effect;
  if (!effect || typeof effect.updateTiming !== "function") return false;
  const { duration, iterations, easing, delay = 0 } = effect.getTiming();
  const name = (animation as CSSAnimation).animationName;
  if (iterations !== Number.POSITIVE_INFINITY && !(iterations === 1 && workAccents.has(name))) return false;
  if (typeof duration !== "number" || duration < SHORTEST_LOOP_MS) return false;
  if (easing?.startsWith("steps(")) return false;
  // The whole turn in steps: the easing between its keyframes stays as the stylesheet says, sampled at each one.
  // A 1.15 s loop with 12 steps otherwise drifts by 50 ms a turn. Staggered dots also need their delays
  // on the grid, or each one wakes the compositor on a different frame.
  // The three typing dots hand the highlight to each other once every four beats.
  const interval = name === "calm-typing-dot" ? 4 * BEAT_MS : BEAT_MS;
  const steps = stepsOf(duration, interval);
  effect.updateTiming({
    duration: steps * interval,
    delay: Math.round(delay / interval) * interval,
    easing: `steps(${steps})`,
  });
  // Every loop's steps fall on the same instants, whenever each one started.
  if (typeof animation.startTime === "number")
    animation.startTime = Math.floor(animation.startTime / interval) * interval;
  return true;
}

/** Holds every loop of the page to the beat, those already running and those to come. Returns what stops it. */
export function installBeat(doc: Document = document): () => void {
  if (typeof doc.getAnimations !== "function") return () => {};
  const started = (e: AnimationEvent) => {
    if (KNOWN_FINITE.has(e.animationName)) return;
    const target = e.target;
    if (!(target instanceof Element) || typeof target.getAnimations !== "function") return;
    // The loop may be on a `::before`: those come only with the subtree, told apart by whose they are.
    for (const a of target.getAnimations(e.pseudoElement ? { subtree: true } : undefined)) {
      if ((a as CSSAnimation).animationName !== e.animationName) continue;
      const effect = a.effect as KeyframeEffect | null;
      if (e.pseudoElement && effect?.target != null && effect.target !== target) continue;
      if ((effect?.pseudoElement ?? "") !== e.pseudoElement) continue;
      keepToBeat(a);
    }
  };
  doc.addEventListener("animationstart", started, { capture: true, passive: true });
  for (const a of doc.getAnimations()) keepToBeat(a);
  return () => doc.removeEventListener("animationstart", started, { capture: true });
}
