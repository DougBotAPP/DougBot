/**
 * The voice player's waiting rule, pure so it is unit-tested: how long a source may take to load before the row says
 * it couldn't play (a slow network, a file the server is still making an M4A of), and what each moment means.
 */
export const LOAD_WAIT_MS = 20_000;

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
