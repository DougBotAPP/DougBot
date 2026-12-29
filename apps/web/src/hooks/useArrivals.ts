import { useCallback, useEffect, useRef, useState } from "react";

/** `setTimeout` that is cleared when the component unmounts (a late state update after leaving the page). */
export function useLater() {
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);
  return useCallback((fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      fn();
    }, ms);
    timers.current.add(timer);
  }, []);
}

type Row = { id: string; updatedAt?: string };
type Highlights = ReadonlyMap<string, object>;
const empty: Highlights = new Map();

/** The timeout owns just its batch. An id may have returned or changed since then. */
export function expireBatch(current: Highlights, batch: Highlights): Highlights {
  if (current === batch) return empty;
  let next: Map<string, object> | undefined;
  for (const [id, token] of batch) {
    if (current.get(id) !== token) continue;
    next ??= new Map(current);
    next.delete(id);
  }
  return next ?? current;
}

/** A board or filtered inbox starts quietly. New rows glow, merged notifications pulse independently. */
export function useArrivals(rows: readonly Row[], scope: string, freshMs: number, ready = true, pulseMs = 0) {
  const prior = useRef<{ scope: string; rows: Map<string, string | undefined> } | null>(null);
  const [fresh, setFresh] = useState(empty);
  const [pulse, setPulse] = useState(empty);
  const later = useLater();
  useEffect(() => {
    if (prior.current && prior.current.scope !== scope) {
      prior.current = null;
      setFresh(empty);
      setPulse(empty);
    }
    if (!ready) return;
    const before = prior.current?.rows;
    const now = new Map<string, string | undefined>();
    const added = new Map<string, object>();
    const changed = new Map<string, object>();
    const token = {};
    for (const { id, updatedAt } of rows) {
      now.set(id, updatedAt);
      if (!before) continue;
      if (!before.has(id)) added.set(id, token);
      else if (pulseMs && before.get(id) !== updatedAt) changed.set(id, token);
    }
    prior.current = { scope, rows: now };
    const show = (batch: Highlights, ms: number, set: typeof setFresh) => {
      if (!batch.size) return;
      set((current) => (current.size ? new Map([...current, ...batch]) : batch));
      later(() => set((current) => expireBatch(current, batch)), ms);
    };
    show(added, freshMs, setFresh);
    show(changed, pulseMs, setPulse);
  }, [rows, scope, freshMs, ready, pulseMs, later]);
  return { fresh, pulse };
}
