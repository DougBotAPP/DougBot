import { utcMillis } from "./calendar-days";

// Read the fields directly where Temporal is native. Older engines and some zone aliases need Intl.
type ZonedFields = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offsetNanoseconds: number;
};
export function temporalFields(
  at: Date & { toTemporalInstant?(): { toZonedDateTimeISO(zone: string): ZonedFields } },
  zone: string,
) {
  // Temporal also accepts full ISO timestamps. Only use it for named zones.
  if (!at.toTemporalInstant || !/^[a-z][a-z0-9_+./-]*$/i.test(zone)) return undefined;
  try {
    return at.toTemporalInstant().toZonedDateTimeISO(zone);
  } catch {
    return undefined;
  }
}

type Transition = ZonedFields & {
  epochMilliseconds: number;
  getTimeZoneTransition(direction: "next"): Transition | null;
};

// Cache only zone data over whole blocks of days. Extra gaps can only
// trigger enumeration. Never cache the times, counts or results of a rule.
type Gap = [number, number];
const transitions = new Map<string, { first: number; last: number; gaps: Gap[] }>();
function gapsIn(zone: string, start: number, end: number) {
  const cached = transitions.get(zone);
  if (cached && cached.first <= start && end <= cached.last) return cached.gaps;
  const first = Math.floor(start / 366) * 366;
  const last = Math.ceil(end / 366) * 366;
  const day = 86_400_000;
  let cursor = temporalFields(new Date((first - 1) * day), zone) as Transition | undefined;
  if (!cursor?.getTimeZoneTransition) return;
  const gaps: Gap[] = [];
  // Pad both ends for UTC offsets. Bound the work on very long histories.
  for (let i = 0; i < 128; i++) {
    const next: Transition | null = cursor.getTimeZoneTransition("next");
    if (!next || next.epochMilliseconds >= (last + 1) * day) {
      if (transitions.size >= 16) transitions.clear();
      transitions.set(zone, { first, last, gaps });
      return gaps;
    }
    const before = next.epochMilliseconds + cursor.offsetNanoseconds / 1e6;
    const after = next.epochMilliseconds + next.offsetNanoseconds / 1e6;
    if (after > before) {
      const midnight = Math.floor(before / day) * day;
      gaps.push([Math.ceil((before - midnight) / 60000), Math.ceil((after - midnight) / 60000)]);
    }
    cursor = next;
  }
}

/** A fold keeps the first instant. In a gap every missing time moves to
 * the first valid minute, which may itself be scheduled. Count by date
 * only when this mapping stays one-to-one and within the same day. */
export function preservesSlots(zone: string, start: number, end: number, times: number[] | null) {
  if (zone === "UTC" || zone === "Etc/UTC") return true;
  const gaps = gapsIn(zone, start, end);
  if (!gaps) return false;
  for (const [lo, hi] of gaps) {
    // Hourly slots can change phase each day. Enumerate them across gaps.
    if (!times || hi >= 1440) return false;
    for (let j = 1; j < times.length; j++)
      if ((times[j - 1] as number) >= lo && (times[j] as number) <= hi) return false;
  }
  return true;
}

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
    if (formatters.size >= 128) formatters.clear();
    formatters.set(timeZone, f);
  }
  return f;
}

/** Seconds matter for historical offsets, including midnight in Havana before 1925. */
export function zonedFields(instant: Date, timeZone: string): ZonedFields | Omit<ZonedFields, "offsetNanoseconds"> {
  if ((timeZone === "UTC" || timeZone === "Etc/UTC") && Number.isFinite(instant.getTime()))
    return {
      year: instant.getUTCFullYear(),
      month: instant.getUTCMonth() + 1,
      day: instant.getUTCDate(),
      hour: instant.getUTCHours(),
      minute: instant.getUTCMinutes(),
      second: instant.getUTCSeconds(),
      offsetNanoseconds: 0,
    };
  const local = temporalFields(instant, timeZone);
  if (local) return local;
  const fields = { year: NaN, month: NaN, day: NaN, hour: NaN, minute: NaN, second: NaN };
  for (const { type, value } of formatter(timeZone).formatToParts(instant)) {
    if (
      type === "year" ||
      type === "month" ||
      type === "day" ||
      type === "hour" ||
      type === "minute" ||
      type === "second"
    )
      fields[type] = Number(value);
  }
  fields.hour %= 24; // Some platforms write midnight as 24 even with h23.
  return fields;
}

/** Wall-clock parts of an instant in a time zone. */
export function zonedParts(instant: Date, timeZone: string) {
  const { year, month, day, hour, minute } = zonedFields(instant, timeZone);
  return { year, month, day, hour, minute };
}

/** Offset (ms) of a time zone at an instant: local wall time minus UTC. */
function offsetAt(instant: number, timeZone: string) {
  const p = zonedFields(new Date(instant), timeZone);
  if ("offsetNanoseconds" in p) return p.offsetNanoseconds / 1e6;
  return utcMillis(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant / 1000) * 1000;
}

/**
 * The instant of a local wall time in a time zone, or null when that time
 * doesn't exist there (skipped by a DST change). For a time that happens
 * twice, the first one.
 */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): Date | null {
  const wall = utcMillis(y, mo - 1, d, h, mi);
  const candidates = [...new Set([offsetAt(wall - 86_400_000, timeZone), offsetAt(wall + 86_400_000, timeZone)])]
    .map((offset) => wall - offset)
    .sort((a, b) => a - b);
  for (const c of candidates) {
    const p = zonedFields(new Date(c), timeZone);
    if (p.year === y && p.month === mo && p.day === d && p.hour === h && p.minute === mi && p.second === 0)
      return new Date(c);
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

/** Resolve a day's sorted wall times together. Only transition days need gap and fold handling per slot. */
export function dayClock(y: number, mo: number, d: number, zone: string) {
  const day = utcMillis(y, mo - 1, d);
  if (zone === "UTC" || zone === "Etc/UTC") return (h: number, mi: number) => new Date(day + (h * 60 + mi) * 60_000);
  const offset = offsetAt(day - 86_400_000, zone);
  return offset === offsetAt(day + 2 * 86_400_000, zone)
    ? (h: number, mi: number) => new Date(day - offset + (h * 60 + mi) * 60_000)
    : (h: number, mi: number) => zonedTimeForward(y, mo, d, h, mi, zone);
}
