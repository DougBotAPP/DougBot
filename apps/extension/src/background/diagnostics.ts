import type { DiagnosticEvent } from "../settings";

const MAX_EVENTS = 60;
const events: DiagnosticEvent[] = [];

export function recordEvent(event: string, detail?: Record<string, unknown>) {
  events.push({
    at: new Date().toISOString(),
    event,
    ...(detail && Object.keys(detail).length > 0 ? { detail } : {}),
  });
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
}

export function recentEvents(): DiagnosticEvent[] {
  return events.slice();
}
