/** Interactive poll cadence when media/speech is active vs idle backoff ceiling (saves CDP DOM evals on 0.3 vCPU). */
export const ACTIVE_POLL_MS = 200;
export const IDLE_POLL_MS = 1000;
export const MEDIA_ACTIVE_HOLD_MS = 3_000;

/** Computes the next meeting-room poll interval: 200 ms while media is active, backing off smoothly to 1000 ms when idle. */
export function meetingPollIntervalMs(opts: { hasMedia: boolean; mediaActive: boolean; idlePolls: number }): number {
  if (!opts.hasMedia) return IDLE_POLL_MS;
  if (opts.mediaActive) return ACTIVE_POLL_MS;
  return Math.min(IDLE_POLL_MS, ACTIVE_POLL_MS * 2 ** Math.min(Math.max(0, opts.idlePolls), 3));
}
