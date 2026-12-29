import type { RunnerPause } from "@dougbot/adapters/machine-protocol";

export { type PauseChoice, pauseUntil } from "@dougbot/client/lib/machines";

/** "+1 hora" on a pause: one more hour from its end (or from now when it already ended). */
export function extendPause(pause: RunnerPause, now: Date = new Date()): string | null {
  if (pause.paused && !pause.until) return null;
  const end = pause.until ? Date.parse(pause.until) : Number.NaN;
  const from = Number.isFinite(end) && end > now.getTime() ? end : now.getTime();
  return new Date(from + 60 * 60 * 1000).toISOString();
}

/**
 * Several organizations, one pause: the one that ends last wins (null = until resumed beats any time).
 * Not paused anywhere → null.
 */
export function combinedPause(pauses: readonly RunnerPause[]): RunnerPause | null {
  let anyPaused = false;
  let bestUntil: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;

  for (const p of pauses) {
    if (!p.paused) continue;
    if (!p.until) return { paused: true, until: null };
    const ms = Date.parse(p.until);
    if (!anyPaused || ms > bestMs) {
      anyPaused = true;
      bestUntil = p.until;
      bestMs = ms;
    }
  }
  return anyPaused ? { paused: true, until: bestUntil } : null;
}
