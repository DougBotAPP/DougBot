import { useEffect, useState } from "react";

export const STEP_EVERY_MS = 2500;

export const stepAt = (sinceMs: number, nowMs: number, steps: number, everyMs = STEP_EVERY_MS) =>
  Math.min(steps - 1, Math.max(0, Math.floor((nowMs - sinceMs) / everyMs)));

/** Wake only on step boundaries, stopping once the final label is visible. */
export function useStepText(active: boolean, steps: string[]) {
  const [since, setSince] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => {
    const start = Date.now();
    setSince(active ? start : null);
    if (active) setNow(start);
  }, [active]);
  const index = since === null ? 0 : stepAt(since, now, steps.length);
  useEffect(() => {
    if (!active || since === null || index >= steps.length - 1) return;
    const deadline = since + (index + 1) * STEP_EVERY_MS;
    const timer = setTimeout(() => setNow(Math.max(Date.now(), deadline)), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [active, since, index, steps.length]);
  return active && since !== null ? steps[index] : undefined;
}
