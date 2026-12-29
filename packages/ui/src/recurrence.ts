import { utcMillis } from "./calendar-days";
/**
 * Structured recurrence (the backend's `rule`): how often, on which days and
 * times, in which zone, from when and until when. Pure date math here; the
 * sentence ("A cada 2 semanas, seg e qua, às 09:00") is the app's, in its
 * language.
 */

import { type Freq, ruleTimes, type ScheduleRule, takeTimes } from "./schedule";
import { dayClock, zonedParts } from "./zone-clock";

export const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export const BUSINESS_DAYS: Weekday[] = ["MO", "TU", "WE", "TH", "FR"];

export type RecurrenceFreq = "once" | Freq;

export interface RecurrenceRule extends Omit<ScheduleRule, "freq" | "time" | "byMonth" | "byWeekday" | "bySetPos"> {
  freq: RecurrenceFreq;
  interval: number;
  byWeekday?: Weekday[];
  bySetPos?: number;
  times: string[];
  start: string;
}

/** Monday = 0 … Sunday = 6. */
export const weekdayIndex = (d: Date) => (d.getUTCDay() + 6) % 7;
export const weekdayOf = (d: Date): Weekday => WEEKDAYS[weekdayIndex(d)] as Weekday;

/** Days as UTC midnights: no DST jumps while walking the calendar. */
const day = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(utcMillis(y ?? 1970, (m ?? 1) - 1, d ?? 1));
};
const plusDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const lastDayOfMonth = (d: Date) => new Date(utcMillis(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();

/** Older platforms can lack a selected zone. The picker has always used UTC in that case. */
export function previewZone(zone: string, from: Date) {
  try {
    if (zone !== "UTC" && zone !== "Etc/UTC") zonedParts(from, zone);
    return zone;
  } catch {
    return "UTC";
  }
}

function timeParts(hm: string) {
  const [h = 0, m = 0] = hm.split(":").map(Number);
  return [h, m] as const;
}

/** One-off reminders follow the same gap and fold rules as the preview. */
export function zonedInstant(ymd: string, hm: string, timeZone: string): Date {
  const d = day(ymd);
  const [h, m] = timeParts(hm);
  const zone = previewZone(timeZone, d);
  return clockFor(d, zone)(h, m) ?? nextDayStart(d, zone);
}

const clockFor = (d: Date, zone: string) => dayClock(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), zone);
// A one-off cannot skip to another occurrence. If the date itself was skipped, use the next day's start.
const nextDayStart = (d: Date, zone: string) => clockFor(plusDays(d, 1), zone)(0, 0) ?? new Date(NaN);

/** Standalone picker dates clamp to the month end and restart the hourly step each morning. */
export function nextOccurrences(rule: RecurrenceRule, from: Date, n = 3): Date[] {
  const timezone = previewZone(rule.timezone, from);
  const times = rule.times.length ? rule.times : ["09:00"];
  const { freq, byWeekday, byMonthDay, bySetPos } = rule;
  if (freq === "once") {
    if (n <= 0 || (rule.until && rule.until < rule.start)) return [];
    const dayStart = day(rule.start);
    const clock = clockFor(dayStart, timezone);
    const out: Date[] = [];
    const seen = new Set<number>();
    for (const hm of [...times].sort()) {
      const at = clock(...timeParts(hm)) ?? nextDayStart(dayStart, timezone);
      if (seen.has(+at)) continue;
      seen.add(+at);
      if (at >= from) out.push(at);
      if (out.length >= n || (rule.count && seen.size >= rule.count)) break;
    }
    return out;
  }
  const monthly = freq === "monthly" && byWeekday?.length && bySetPos;
  const schedule = {
    ...rule,
    freq,
    timezone,
    times,
    byWeekday: !byWeekday?.length || freq === "yearly" || (freq === "monthly" && !monthly) ? undefined : byWeekday,
    byMonthDay: !byMonthDay?.length || freq !== "monthly" || monthly ? undefined : byMonthDay,
    bySetPos: monthly ? bySetPos : undefined,
  };
  return takeTimes(ruleTimes(schedule, from, undefined, "picker"), n);
}

/** A sensible rule for a new choice of frequency, keeping times, zone and period. */
export function ruleFor(freq: RecurrenceFreq, base: RecurrenceRule): RecurrenceRule {
  const keep = { times: base.times, timezone: base.timezone, start: base.start, until: base.until, count: base.count };
  const startDay = day(base.start);
  switch (freq) {
    case "once":
      return { freq, interval: 1, ...keep, until: null, count: null };
    case "hourly":
      return { freq, interval: 1, ...keep, times: [base.times[0] ?? "09:00"] };
    case "daily":
      return { freq, interval: 1, ...keep };
    case "weekly":
      return { freq, interval: 1, byWeekday: [weekdayOf(startDay)], ...keep };
    case "monthly":
      return { freq, interval: 1, byMonthDay: [startDay.getUTCDate()], ...keep };
    case "yearly":
      return { freq, interval: 1, ...keep };
  }
}

/** The weekday of a `YYYY-MM-DD` day. */
export const weekdayOfYmd = (ymd: string) => weekdayOf(day(ymd));
/** Which occurrence of its weekday a day is in its month (1–5), and whether it's the last. */
export function weekdayPosition(ymd: string) {
  const d = day(ymd);
  const nth = Math.ceil(d.getUTCDate() / 7);
  return { nth, last: d.getUTCDate() + 7 > lastDayOfMonth(d), weekday: weekdayOf(d) };
}
