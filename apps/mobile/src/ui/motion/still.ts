import { useLivePaused } from "@/agent/live";
import { useReducedMotion } from "../theme";
import { useAppInFront } from "./light";

/**
 * Whether a looping animation (a pulse, a sheen, a turning ring) stays still here: with Reduce Motion on, on a
 * screen that isn't showing (`LivePause`: a screen under a pushed one stays mounted in the native stack, and a loop
 * there would keep the UI thread drawing what nobody sees), or while the app isn't active (`useAppInFront`). A loop
 * that reads this starts when it turns false and is cancelled when it turns true.
 */
export function useStillMotion(extra = false): boolean {
  const reduced = useReducedMotion();
  const paused = useLivePaused();
  const inFront = useAppInFront();
  return reduced || paused || !inFront || extra;
}
