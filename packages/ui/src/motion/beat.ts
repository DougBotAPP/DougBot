/**
 * One beat for every endless loop on the page (docs/adr/doug-0223-quiet-at-rest.md). A dot that pulses, a face that
 * bobs at work, a bar that sweeps: each CSS loop made the browser draw the window on every frame of the screen, 60 to
 * 120 times a second, for as long as an agent worked, and loops out of step added up. Here each one moves in steps of
 * `BEAT_MS`, on the same clock, so all of them together draw the window ten times a second.
 *
 * It listens for the loops as they start: a new one anywhere is held to the beat with nothing to remember. What plays
 * once (a hover, an entrance, a dialog) is never touched and stays as smooth as the screen.
 */

/** Between two steps: 6 frames of a 60 Hz screen, 12 of a 120 Hz one. */
export const BEAT_MS = 100;
/** A loop shorter than this is a shake (the widgets being arranged), not a pulse: in steps it would lose its shape. */
export const SHORTEST_LOOP_MS = 600;

/** How many steps one turn of a loop takes. */
export const stepsOf = (durationMs: number) => Math.max(2, Math.round(durationMs / BEAT_MS));

/** Holds one animation to the beat, if it is an endless loop. */
export function keepToBeat(animation: Animation): boolean {
  const effect = animation.effect;
  if (!effect || typeof effect.updateTiming !== "function") return false;
  const { duration, iterations, easing } = effect.getTiming();
  if (iterations !== Number.POSITIVE_INFINITY || typeof duration !== "number" || duration < SHORTEST_LOOP_MS)
    return false;
  if (easing?.startsWith("steps(")) return false;
  // The whole turn in steps: the easing between its keyframes stays as the stylesheet says, sampled at each one.
  effect.updateTiming({ easing: `steps(${stepsOf(duration)})` });
  // Every loop's steps fall on the same instants, whenever each one started.
  if (typeof animation.startTime === "number")
    animation.startTime = Math.floor(animation.startTime / BEAT_MS) * BEAT_MS;
  return true;
}

/** Holds every loop of the page to the beat, those already running and those to come. Returns what stops it. */
export function installBeat(doc: Document = document): () => void {
  if (typeof doc.getAnimations !== "function") return () => {};
  const started = (e: AnimationEvent) => {
    const target = e.target;
    if (!(target instanceof Element) || typeof target.getAnimations !== "function") return;
    // The loop may be on a `::before`: those come only with the subtree, told apart by whose they are.
    for (const a of target.getAnimations(e.pseudoElement ? { subtree: true } : undefined)) {
      if ((a as CSSAnimation).animationName !== e.animationName) continue;
      if (((a.effect as KeyframeEffect | null)?.pseudoElement ?? "") !== e.pseudoElement) continue;
      keepToBeat(a);
    }
  };
  doc.addEventListener("animationstart", started, { capture: true, passive: true });
  for (const a of doc.getAnimations()) keepToBeat(a);
  return () => doc.removeEventListener("animationstart", started, { capture: true });
}
