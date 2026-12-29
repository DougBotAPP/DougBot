import { isoDay, utcMillis } from "./calendar-days";
import { dayClock, preservesSlots, zonedParts } from "./zone-clock";

/**
 * Recurrence rules (RRULE-like, as JSON) for routines and calendar events.
 * Evaluated on local dates and wall-clock times in the rule's time zone, so
 * "every Monday at 9am" stays at 9:00 across DST. Cron can't say "every 2
 * weeks" or "last business day of the month"; these rules can.
 */
export type Weekday = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";
export const FREQS = ["hourly", "daily", "weekly", "monthly", "yearly"] as const;
export type Freq = (typeof FREQS)[number];

export interface ScheduleRule {
  freq: Freq;
  /** Every n periods (default 1). */
  interval?: number;
  /** Days of the week; in monthly/yearly rules they may carry a position: "2TU" (2nd Tuesday), "-1FR" (last Friday). */
  byWeekday?: string[];
  /** Days of the month, 1..31; negative from the end (-1 = last day). */
  byMonthDay?: number[];
  /** Months, 1..12 (yearly). */
  byMonth?: number[];
  /** Picks among the days a month rule matched: 1 = first, -1 = last ("last business day"). One or several. */
  bySetPos?: number | number[];
  /** Wall-clock time(s), "HH:MM" (hourly: only the minutes count). */
  time?: string;
  times?: string[];
  /** IANA time zone the dates and times are in. */
  timezone: string;
  /** First day ("YYYY-MM-DD"): intervals count from here. */
  start?: string;
  /** Last day, inclusive ("YYYY-MM-DD"). */
  until?: string | null;
  /** At most this many occurrences, counted from `start`. */
  count?: number | null;
}

export const WEEKDAYS: Weekday[] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
export const DAY_SPEC = /^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/;

const dayNumber = (y: number, m: number, d: number) => Math.floor(utcMillis(y, m - 1, d) / 86_400_000);
export const fromDayNumber = (n: number) => {
  const dt = new Date(n * 86_400_000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), weekday: dt.getUTCDay() };
};
const lastCalendarDay = dayNumber(9999, 12, 31);
const daysIn = (y: number, m: number) => new Date(utcMillis(y, m, 0)).getUTCDate();
export const parseDate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  return dayNumber(y, m, d);
};
export const localDate = (instant: Date, timezone: string) => {
  const p = zonedParts(instant, timezone);
  return isoDay(p.year, p.month, p.day);
};
export const setPos = (rule: Pick<ScheduleRule, "bySetPos">) =>
  rule.bySetPos === undefined ? [] : typeof rule.bySetPos === "number" ? [rule.bySetPos] : rule.bySetPos;

export function takeTimes(times: Iterable<Date>, limit: number): Date[] {
  const out: Date[] = [];
  if (limit <= 0) return out;
  for (const at of times) {
    out.push(at);
    if (out.length >= limit) break;
  }
  return out;
}

const sorted = (ns: number[]) => [...new Set(ns)].sort((a, b) => a - b);
const mod = (n: number, step: number) => ((n % step) + step) % step;
const sundayIndex = (n: number) => mod(n + 4, 7); // 1970-01-01 was Thursday.
const monday = (n: number) => n - mod(n + 3, 7);
const monthOf = ({ y, m }: { y: number; m: number }) => y * 12 + m - 1;

/** Select ordinals only after intersecting the two filters and deduplicating days. */
function monthDays(rule: ScheduleRule, first: number, length: number, fallback: number, clamp: boolean) {
  let days: number[] = [];
  if (rule.byWeekday) {
    for (const spec of rule.byWeekday) {
      const wd = WEEKDAYS.indexOf(spec.slice(-2) as Weekday);
      const pos = Number(spec.slice(0, -2));
      const start = 1 + mod(wd - sundayIndex(first), 7);
      if (!pos) {
        for (let d = start; d <= length; d += 7) days.push(d);
      } else {
        const index = pos > 0 ? pos - 1 : Math.floor((length - start) / 7) + 1 + pos;
        const d = start + 7 * index;
        if (d >= 1 && d <= length) days.push(d);
      }
    }
  }
  if (rule.byMonthDay || !rule.byWeekday) {
    const wanted = (rule.byMonthDay ?? [fallback]).map((n) =>
      n < 0 ? length + 1 + n : clamp ? Math.min(n, length) : n,
    );
    days = wanted.filter((d) => d >= 1 && d <= length && (!rule.byWeekday || days.includes(d)));
  }
  days = sorted(days);
  if (!rule.bySetPos) return days;
  return sorted(setPos(rule).flatMap((p) => days.at(p > 0 ? p - 1 : p) ?? []));
}

function weekOffsets(rule: ScheduleRule, start: number) {
  const weekdays = rule.byWeekday?.map((w) => WEEKDAYS.indexOf(w as Weekday)) ?? [sundayIndex(start)];
  return sorted(weekdays.map((w) => (w + 6) % 7));
}

/** Jump directly to aligned periods. A week begins on Monday, including before the Unix epoch. */
function* matchingDays(
  rule: ScheduleRule,
  start: number,
  first: number,
  last: number,
  every: number,
  clamp: boolean,
  hour0: number,
) {
  if (first > last) return;
  if (rule.freq === "monthly" || rule.freq === "yearly") {
    const base = fromDayNumber(start);
    const origin = rule.freq === "monthly" ? monthOf(base) : base.y * 12;
    const end = monthOf(fromDayNumber(last));
    const step = rule.freq === "monthly" ? every : 12 * every;
    const offsets = rule.freq === "monthly" ? [0] : sorted(rule.byMonth ?? [base.m]).map((m) => m - 1);
    const begin = monthOf(fromDayNumber(first));
    const period = Math.floor((begin - origin) / step);
    for (let i = origin + period * step; i <= end; i += step) {
      for (const offset of offsets) {
        const month = i + offset;
        if (month < begin || month > end) continue;
        const y = Math.floor(month / 12),
          m = (month % 12) + 1;
        const day = dayNumber(y, m, 1);
        for (const d of monthDays(rule, day, daysIn(y, m), base.d, clamp)) {
          const n = day + d - 1;
          if (n >= first && n <= last) yield n;
        }
      }
    }
    return;
  }
  if (rule.freq === "weekly") {
    const span = every * 7;
    const offsets = weekOffsets(rule, start);
    const week = monday(first);
    for (let n = week + mod(monday(start) - week, span); n <= last; n += span) {
      for (const offset of offsets) if (n + offset >= first && n + offset <= last) yield n + offset;
    }
    return;
  }
  const weekdays = rule.byWeekday?.map((w) => WEEKDAYS.indexOf(w as Weekday));
  // At intervals of at least a day, walk the aligned wall minutes directly.
  // Shorter hourly rules have a slot every day. The picker restarts each day.
  const sparse = rule.freq === "hourly" && !clamp && every >= 24;
  const step = sparse ? every * 60 : rule.freq === "daily" ? every * 1440 : 1440;
  const anchor = start * 1440 + (sparse ? hour0 : 0);
  const begin = first * 1440 + mod(anchor - first * 1440, step);
  let weekdayMatched = false;
  for (let minute = begin; minute < (last + 1) * 1440; minute += step) {
    const n = Math.floor(minute / 1440);
    if (weekdays && !weekdays.includes(sundayIndex(n))) {
      // After 168 whole-hour steps the hour of the week repeats.
      if (!weekdayMatched && minute - begin >= 167 * step) return;
      continue;
    }
    weekdayMatched = true;
    if (rule.byMonthDay) {
      const { y, m, d } = fromDayNumber(n);
      if (!rule.byMonthDay.some((v) => (v > 0 ? v : daysIn(y, m) + 1 + v) === d)) continue;
    }
    yield n;
  }
}

function localDay(at: Date, zone: string) {
  if (zone === "UTC" || zone === "Etc/UTC") return Math.floor(at.getTime() / 86_400_000);
  const { year, month, day } = zonedParts(at, zone);
  return dayNumber(year, month, day);
}

/** Normalized schedules. The standalone picker also supports clamping a missing day to month end. */
export function* ruleTimes(rule: ScheduleRule, from: Date, to?: Date, mode: "schedule" | "picker" = "schedule") {
  const picker = mode === "picker";
  const { timezone, count } = rule;
  const every = Math.max(1, rule.interval || 1);
  const today = localDay(from, timezone);
  const start = rule.start ? parseDate(rule.start) : today;
  const until = rule.until ? parseDate(rule.until) : Infinity;
  if (until < today) return;
  let first = count ? start : Math.max(start, today);
  const times = sorted(
    (rule.times ?? ["09:00"]).map((t) => {
      const [h = 0, m = 0] = t.split(":").map(Number);
      return h * 60 + m;
    }),
  );
  const hour0 = times[0] ?? 0;
  let seen = 0;
  const hourly = rule.freq === "hourly";
  // Count complete days only if every slot maps to its own instant.
  if (count && today > start && !rule.byMonthDay) {
    const daily = rule.freq === "daily" && !rule.byWeekday;
    const weekly = rule.freq === "weekly" || (rule.freq === "daily" && every === 1 && rule.byWeekday);
    if (
      (daily || weekly || (hourly && !picker && !rule.byWeekday)) &&
      ((count >= 16 && today - start >= 16) || timezone === "UTC" || timezone === "Etc/UTC") &&
      preservesSlots(timezone, start, today, hourly ? null : times)
    ) {
      if (daily) seen = Math.ceil((today - start) / every) * times.length;
      else if (hourly) seen = Math.ceil(((today - start) * 1440 - hour0) / (every * 60));
      else {
        const span = every * 7;
        for (const offset of weekOffsets(rule, start)) {
          const day = monday(start) + offset;
          const initial = day < start ? day + span : day;
          if (initial < today) seen += Math.ceil((today - initial) / span) * times.length;
        }
      }
      if (seen >= count) return;
      first = today;
    }
  }
  // Month-day filters can miss many aligned periods. Allow a full Gregorian cycle.
  const span =
    rule.freq === "yearly" || rule.freq === "monthly" || rule.byMonthDay
      ? 146097 * every
      : Math.max(366 * 12, 14 * every);
  const last = Math.min(to ? localDay(to, timezone) + 1 : Math.max(today, start) + span, until, lastCalendarDay);
  let previous = -Infinity;
  for (const n of matchingDays(rule, start, first, last, every, picker, hour0)) {
    // Hourly phase is measured from the first slot, including on days skipped by a weekday filter.
    const begin = hourly && !picker && n > start ? mod(hour0 - (n - start) * 1440, every * 60) : hour0;
    if (hourly && begin >= 1440) continue;
    const { y, m, d } = fromDayNumber(n);
    const clock = dayClock(y, m, d, timezone);
    for (let i = 0; hourly ? begin + i * every * 60 < 1440 : i < times.length; i++) {
      const minute = hourly ? begin + i * every * 60 : (times[i] as number);
      const at = clock(Math.floor(minute / 60), minute % 60);
      if (!at || at.getTime() <= previous) continue;
      if (to && at >= to) return;
      previous = at.getTime();
      if (at >= from) yield at;
      if (count && ++seen >= count) return;
    }
  }
}
