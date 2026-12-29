import { utcMillis } from "@dougbot/ui/calendar-days";
import { dayClock, zonedParts } from "@dougbot/ui/zone-clock";

export { dayClock, zonedParts, zonedTime, zonedTimeForward } from "@dougbot/ui/zone-clock";

/**
 * Five-field cron (minute hour day-of-month month day-of-week) evaluated in
 * an IANA time zone, without dependencies. Supports `*`, lists, ranges and
 * steps (`*\/15`, `1-5`, `1,3,5`, `9-17/2`); day-of-week 0 or 7 is Sunday.
 * When both day fields are restricted, a day matches either (as in Vixie
 * cron).
 *
 * Daylight saving time, the same as recurrence rules (`rrule.ts`): a local
 * time that doesn't exist (the hour skipped in spring) moves forward to the
 * first valid minute after it, the same day; a local time that happens twice
 * (autumn) runs once, at its first occurrence.
 */
export interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

function field(text: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part.trim());
    if (!m || (m[1] === "*" && m[2])) throw new Error(`invalid cron field "${part}"`);
    const step = m[3] ? Number(m[3]) : 1;
    let from: number;
    let to: number;
    if (m[1] === "*") {
      from = min;
      to = max;
    } else {
      from = Number(m[1]);
      to = m[2] ? Number(m[2]) : m[3] ? max : from;
    }
    if (from < min || to > max || from > to || step < 1) throw new Error(`cron value out of range in "${part}"`);
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("cron needs 5 fields: minute hour day month weekday");
  const [mi = "", h = "", d = "", mo = "", w = ""] = parts;
  const weekdays = field(w, 0, 7);
  if (weekdays.has(7)) {
    weekdays.delete(7);
    weekdays.add(0);
  }
  return {
    minutes: field(mi, 0, 59),
    hours: field(h, 0, 23),
    days: field(d, 1, 31),
    months: field(mo, 1, 12),
    weekdays,
    dayRestricted: d !== "*",
    weekdayRestricted: w !== "*",
  };
}

export const isValidCron = (expression: string) => {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
};

/** Keep one parsed expression and one clock per matching day across a whole calendar window. */
export function* cronTimes(expression: string | CronSpec, timeZone: string, after: Date, to?: Date) {
  const spec = typeof expression === "string" ? parseCron(expression) : expression;
  const start = zonedParts(after, timeZone);
  const day = utcMillis(start.year, start.month - 1, start.day);
  const minutes = [...spec.minutes].sort((a, b) => a - b);
  const hours = [...spec.hours].sort((a, b) => a - b);
  let previous = after.getTime();
  // A Feb 29 can be eight years away across a non-leap century.
  for (let date = day; date < previous + 366 * 9 * 86_400_000; date += 86_400_000) {
    if (to && date > to.getTime() + 86_400_000) return;
    const local = new Date(date);
    const mo = local.getUTCMonth() + 1;
    if (!spec.months.has(mo)) continue;
    const d = local.getUTCDate();
    const dom = spec.days.has(d);
    const dow = spec.weekdays.has(local.getUTCDay());
    if (!(spec.dayRestricted && spec.weekdayRestricted ? dom || dow : dom && dow)) continue;
    const clock = dayClock(local.getUTCFullYear(), mo, d, timeZone);
    for (const h of hours) {
      if (date === day && h < start.hour) continue;
      for (const mi of minutes) {
        // A repeated minute runs only on its first occurrence. Elapsed wall slots cannot fire again.
        if (date === day && h === start.hour && mi <= start.minute) continue;
        const at = clock(h, mi);
        if (!at || at.getTime() <= previous) continue;
        if (to && at >= to) return;
        previous = at.getTime();
        yield at;
      }
    }
  }
}

/** The next instant strictly after `after` that matches in `timeZone`. */
export function nextCronTime(expression: string | CronSpec, timeZone: string, after: Date): Date | null {
  return cronTimes(expression, timeZone, after).next().value ?? null;
}
