import { isoDay, localDate, utcMillis } from "@dougbot/ui/calendar-days";
import { zonedFields, zonedParts, zonedTime, zonedTimeForward } from "@dougbot/ui/zone-clock";
import { clockHour, dateFormat } from "./format";

/** A moment on a zone's clock, by its numbers; null where the platform doesn't know the zone. */
function zoneClock(at: Date, zone: string) {
  try {
    const { year: y, month: m, day: d, hour: h, minute: mi } = zonedParts(at, zone);
    const clock = { y, m, d, h, mi };
    return Object.values(clock).some(Number.isNaN) ? null : clock;
  } catch {
    return null;
  }
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** A moment as the day and time a zone's clock shows (`YYYY-MM-DD`, `HH:MM`); null for a zone the platform lacks. */
export function zoneWall(at: Date, zone: string): { day: string; time: string } | null {
  const c = zoneClock(at, zone);
  return c ? { day: isoDay(c.y, c.m, c.d), time: `${pad2(c.h)}:${pad2(c.mi)}` } : null;
}

/**
 * A zone's day and time as a local `Date` carrying the same numbers: what a day list or a "today" built for this
 * device's clock reads to follow that zone's calendar instead. Never a moment to compare or send.
 */
export function zoneToday(now: Date, zone: string): Date {
  const c = zoneClock(now, zone);
  return c ? localDate(c.y, c.m - 1, c.d, c.h, c.mi, now.getUTCSeconds(), now.getUTCMilliseconds()) : now;
}

/** Timed items keep their real instants. Only days in the picker are device-local
 * dates. Read the displayed minute separately, even if the device skipped it. */
export function calendarClock(zone: string, local: string | null) {
  const here = zone === local;
  const dates = new WeakMap<Date, { instant: number; day: Date; minute: number; second: number }>();
  const starts = new Map<number, number>();
  function fields(at: Date) {
    let found = dates.get(at);
    if (found?.instant !== at.getTime()) {
      const { year, month, day, hour, minute, second } = zonedFields(at, zone);
      found = { instant: at.getTime(), day: localDate(year, month - 1, day, 12), minute: hour * 60 + minute, second };
      dates.set(at, found);
    }
    return found;
  }
  const day = (at: Date) => (here ? at : fields(at).day);
  const minute = (at: Date) => (here ? at.getHours() * 60 + at.getMinutes() : fields(at).minute);
  const second = (at: Date) => (here ? at.getSeconds() : fields(at).second);
  function dayStart(d: Date, offset = 0): Date {
    const y = d.getFullYear(),
      m = d.getMonth(),
      n = d.getDate() + offset;
    if (here) return localDate(y, m, n);
    const key = utcMillis(y, m, n);
    if (!Number.isFinite(key)) return new Date(NaN);
    let at = starts.get(key);
    if (at === undefined) {
      const date = new Date(key);
      const first = zonedTimeForward(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 0, 0, zone);
      // A wholly skipped civil date occupies no time.
      at = +(first ?? dayStart(d, offset + 1));
      if (starts.size >= 128) starts.clear();
      starts.set(key, at);
    }
    return new Date(at);
  }
  function shift(at: Date, days: number, minutes: number) {
    if (!days && !minutes) return at;
    const d = day(at);
    const wall = new Date(utcMillis(d.getFullYear(), d.getMonth(), d.getDate() + days, 0, minute(at) + minutes));
    // Prefer the same offset inside a fold. A move at 01:15 on the second
    // pass through the hour must not jump back to the first 01:30.
    const candidate = new Date(at.getTime() + (days * 1440 + minutes) * 60_000);
    const target = day(candidate);
    if (
      target.getFullYear() === wall.getUTCFullYear() &&
      target.getMonth() === wall.getUTCMonth() &&
      target.getDate() === wall.getUTCDate() &&
      second(candidate) === second(at) &&
      minute(candidate) === wall.getUTCHours() * 60 + wall.getUTCMinutes()
    )
      return candidate;
    const moved = zonedTime(
      wall.getUTCFullYear(),
      wall.getUTCMonth() + 1,
      wall.getUTCDate(),
      wall.getUTCHours(),
      wall.getUTCMinutes(),
      zone,
    );
    return moved && new Date(+moved + second(at) * 1000 + at.getUTCMilliseconds());
  }
  let formatter: { locale: string; format: (at: Date) => string } | undefined;
  function time(locale: string, at: Date) {
    if (formatter?.locale !== locale)
      formatter = {
        locale,
        format: dateFormat(locale, { hour: clockHour(locale), minute: "2-digit", timeZone: zone }).format,
      };
    return formatter.format(at);
  }
  return { day, minute, second, dayStart, shift, time, zone };
}

export type CalendarClock = ReturnType<typeof calendarClock>;

/** The moment a day and time on a zone's clock stand for; null when they aren't one or the zone is unknown. */
export function zoneInstant(day: string, time: string, zone: string): Date | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return null;
  try {
    return zonedTime(Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2]), zone);
  } catch {
    return null;
  }
}

/** An all-day boundary is the first real minute of the date, even where a clock jumps at midnight. */
export function zoneDayStart(day: string, zone: string): Date | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!d) return null;
  try {
    return zonedTimeForward(Number(d[1]), Number(d[2]), Number(d[3]), 0, 0, zone);
  } catch {
    return null;
  }
}
