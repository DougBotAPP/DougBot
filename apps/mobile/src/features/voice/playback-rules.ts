/**
 * The voice player's waiting rule, pure so it is unit-tested: how long a source may take to load before the row says
 * it couldn't play (a slow network, a file the server is still making an M4A of), and what each moment means.
 */
export const LOAD_WAIT_MS = 20_000;

/**
 * Whether a sound is over: the player says so, or it is within its last tenth of a second. A share of the whole alone
 * (99.8 %) cut the last seconds off an hour's recording.
 */
export const isOver = (at: { fraction: number; leftSeconds: number; finished: boolean }) =>
  at.finished || (at.fraction >= 0.998 && at.leftSeconds < 0.1);

export function loadOutcome(state: {
  loaded: boolean;
  error: boolean;
  overtaken: boolean;
  waitedMs: number;
}): "loaded" | "failed" | "overtaken" | "waiting" {
  if (state.overtaken) return "overtaken";
  if (state.error) return "failed";
  if (state.loaded) return "loaded";
  return state.waitedMs >= LOAD_WAIT_MS ? "failed" : "waiting";
}
