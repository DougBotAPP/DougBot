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

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock parts of an instant in a time zone. */
export function zonedParts(instant: Date, timeZone: string) {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (const p of formatter(timeZone).formatToParts(instant)) {
    switch (p.type) {
      case "year":
        year = Number(p.value);
        break;
      case "month":
        month = Number(p.value);
        break;
      case "day":
        day = Number(p.value);
        break;
      case "hour":
        hour = Number(p.value);
        break;
      case "minute":
        minute = Number(p.value);
        break;
    }
  }
  return { year, month, day, hour, minute };
}

/** Offset (ms) of a time zone at an instant: local wall time minus UTC. */
function offsetAt(instant: number, timeZone: string) {
  const p = zonedParts(new Date(instant), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(instant / 60_000) * 60_000;
}

/**
 * The instant of a local wall time in a time zone, or null when that time
 * doesn't exist there (skipped by a DST change). For a time that happens
 * twice, the first one.
 */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): Date | null {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const candidates = [...new Set([offsetAt(wall - 86_400_000, timeZone), offsetAt(wall + 86_400_000, timeZone)])]
    .map((offset) => wall - offset)
    .sort((a, b) => a - b);
  for (const c of candidates) {
    const p = zonedParts(new Date(c), timeZone);
    if (p.year === y && p.month === mo && p.day === d && p.hour === h && p.minute === mi) return new Date(c);
  }
  return null;
}

/**
 * The instant of a local wall time, a time skipped by DST moved forward to the first valid minute after
 * it (the same day): the one semantics schedules use. Null only when nothing is left of that day.
 */
export function zonedTimeForward(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  timeZone: string,
): Date | null {
  if (!Number.isInteger(h) || !Number.isInteger(mi) || h < 0 || h >= 24 || mi < 0 || mi >= 60) return null;
  let at = zonedTime(y, mo, d, h, mi, timeZone);
  if (at) return at;
  // A missing minute is in the day's gap. Find its end, including three-hour jumps and whole skipped days.
  let lo = h * 60 + mi + 1;
  let hi = 24 * 60;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = zonedTime(y, mo, d, Math.floor(mid / 60), mid % 60, timeZone);
    if (candidate) {
      at = candidate;
      hi = mid;
    } else lo = mid + 1;
  }
  return at;
}

type DayClock = (h: number, mi: number) => Date | null;
const DAY_CLOCK_CACHE_MAX = 4096;
const dayClockCache = new Map<string, DayClock>();

/** Resolve a day's sorted wall times together. Only transition days need gap and fold handling per slot. */
export function dayClock(y: number, mo: number, d: number, zone: string): DayClock {
  const key = `${zone}:${y}-${mo}-${d}`;
  const hit = dayClockCache.get(key);
  if (hit) return hit;
  const day = Date.UTC(y, mo - 1, d);
  const offset = offsetAt(day - 86_400_000, zone);
  const clock: DayClock =
    offset === offsetAt(day + 2 * 86_400_000, zone)
      ? (h: number, mi: number) => new Date(day - offset + (h * 60 + mi) * 60_000)
      : (() => {
          const slots = new Map<number, number | null>();
          return (h: number, mi: number) => {
            const slot = h * 60 + mi;
            const cached = slots.get(slot);
            if (cached !== undefined) return cached === null ? null : new Date(cached);
            const at = zonedTimeForward(y, mo, d, h, mi, zone);
            slots.set(slot, at ? at.getTime() : null);
            return at;
          };
        })();
  if (dayClockCache.size >= DAY_CLOCK_CACHE_MAX) {
    const oldest = dayClockCache.keys().next().value;
    if (oldest !== undefined) dayClockCache.delete(oldest);
  }
  dayClockCache.set(key, clock);
  return clock;
}

/** Keep one parsed expression and one clock per matching day across a whole calendar window. */
export function* cronTimes(expression: string | CronSpec, timeZone: string, after: Date, to?: Date) {
  const spec = typeof expression === "string" ? parseCron(expression) : expression;
  const start = zonedParts(after, timeZone);
  const day = Date.UTC(start.year, start.month - 1, start.day);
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
