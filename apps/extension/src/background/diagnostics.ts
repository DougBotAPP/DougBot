import type { DiagnosticEvent } from "../settings";

interface RingEntry {
  at: number;
  event: string;
  detail: Record<string, unknown> | undefined;
}

const MAX_EVENTS = 60;
const ring: Array<RingEntry | undefined> = new Array(MAX_EVENTS);
let head = 0;
let count = 0;

function hasKeys(obj: Record<string, unknown> | undefined): obj is Record<string, unknown> {
  if (!obj) return false;
  for (const key in obj) {
    if (Object.hasOwn(obj, key)) return true;
  }
  return false;
}

export function recordEvent(event: string, detail?: Record<string, unknown>) {
  const slot = ring[head];
  if (slot) {
    slot.at = Date.now();
    slot.event = event;
    slot.detail = detail;
  } else {
    ring[head] = { at: Date.now(), event, detail };
  }
  head = (head + 1) % MAX_EVENTS;
  if (count < MAX_EVENTS) count += 1;
}

export function recentEvents(): DiagnosticEvent[] {
  if (count === 0) return [];
  const out = new Array<DiagnosticEvent>(count);
  const start = count < MAX_EVENTS ? 0 : head;
  for (let i = 0; i < count; i++) {
    const entry = ring[(start + i) % MAX_EVENTS] as RingEntry;
    out[i] = hasKeys(entry.detail)
      ? { at: new Date(entry.at).toISOString(), event: entry.event, detail: entry.detail }
      : { at: new Date(entry.at).toISOString(), event: entry.event };
  }
  return out;
}

/** Resets the diagnostic ring buffer (intended for unit tests). */
export function clearEvents() {
  ring.fill(undefined);
  head = 0;
  count = 0;
}
