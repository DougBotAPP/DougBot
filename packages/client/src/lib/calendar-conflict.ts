import type { Agenda, CalendarEvent } from "../api/types";
import { agendaRange, taskMinutes } from "./agenda";
import { addDays } from "./calendar";
import { clockHour, dateOnly, toYmd } from "./format";
import { zoneInstant, zoneWall } from "./zone-clock";

export interface EventSlot {
  start: Date;
  end: Date;
}

export const shiftDay = (day: string, days: number) => toYmd(addDays(dateOnly(day), days));

// The server filters by instant, but an all-day event keeps its dates even when viewed in another zone.
// Allow for UTC−12 through UTC+14 on both edges of the agenda query.
const ZONE_SPAN = 26 * 60 * 60_000;
export const agendaAnchor = (start: Date) => new Date(start.getTime() - ZONE_SPAN);

/** Keep an exact instant when the clock repeats an hour, including after accepting a suggestion. */
export function eventInstant(day: string, time: string, zone: string, exact?: Date) {
  const prior = exact && zoneWall(exact, zone);
  if (prior?.day === day && prior.time === time) return exact;
  const at = zoneInstant(day, time, zone);
  const wall = at && zoneWall(at, zone);
  // A spring-forward gap has no such time. Don't silently save a different one.
  return wall?.day === day && wall.time === time ? at : null;
}

/**
 * The person's Agenda already excludes declined invites and other people's meetings. Include connected calendars
 * and planned work, never floating deadlines or agent runs. Only the occurrence being changed is free.
 */
export function calendarConflict(
  agenda: Pick<Agenda, "events" | "tasks">,
  slot: EventSlot,
  zone: string,
  editing: Pick<CalendarEvent, "id" | "start"> | null,
) {
  const start = slot.start.getTime();
  const end = slot.end.getTime();
  const duration = end - start;
  if (!(duration > 0)) return null;
  const busy: { start: number; end: number }[] = [];
  for (const e of agenda.events) {
    if (e.provider === "internal" && e.id === editing?.id && Date.parse(e.start) === Date.parse(editing.start))
      continue;
    // All-day dates travel with the calendar, unlike timed events. The stored last date is inclusive.
    const from = e.allDay && e.startDate ? zoneInstant(e.startDate, "00:00", zone) : new Date(e.start);
    const to = e.allDay && e.endDate ? zoneInstant(shiftDay(e.endDate, 1), "00:00", zone) : new Date(e.end);
    if (from && to && to > from) busy.push({ start: from.getTime(), end: to.getTime() });
  }
  for (const task of agenda.tasks) {
    if (!task.at || task.status === "done") continue;
    const at = Date.parse(task.at);
    busy.push({ start: at, end: at + taskMinutes(task) * 60_000 });
  }
  let candidate = start;
  let until = start;
  for (const block of busy.sort((a, b) => a.start - b.start)) {
    if (block.start >= candidate + duration) break;
    if (block.end <= candidate) continue;
    if (block.start < end) until = Math.max(until, block.end);
    // The form accepts whole minutes. Keep a 14:20 finish at 14:20, not at the next quarter hour.
    candidate = Math.ceil(block.end / 60_000) * 60_000;
  }
  if (candidate === start) return null;
  const next = { start: new Date(candidate), end: new Date(candidate + duration) };
  return {
    until: new Date(until),
    // No suggestion beyond the days the server checked.
    next: next.end.getTime() <= Date.parse(agendaRange(agendaAnchor(slot.start)).to) - ZONE_SPAN ? next : null,
  };
}

const SLOT_CLOCK_CACHE = new Map<string, Intl.DateTimeFormat>();

function slotClockFmt(locale: string, zone: string, withDate: boolean): Intl.DateTimeFormat {
  const key = `${locale}|${zone}|${withDate ? 1 : 0}`;
  let fmt = SLOT_CLOCK_CACHE.get(key);
  if (!fmt) {
    if (SLOT_CLOCK_CACHE.size >= 64) SLOT_CLOCK_CACHE.clear();
    fmt = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      hour: clockHour(locale),
      minute: "2-digit",
      ...(withDate ? { day: "numeric", month: "short" } : {}),
    });
    SLOT_CLOCK_CACHE.set(key, fmt);
  }
  return fmt;
}

/** A slot on the form's clock. Include the date wherever the time alone would be ambiguous. */
export function slotClock(locale: string, zone: string, at: Date, day: string) {
  return slotClockFmt(locale, zone, zoneWall(at, zone)?.day !== day).format(at);
}
