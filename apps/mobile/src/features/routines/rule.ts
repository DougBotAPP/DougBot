import { toYmd } from "@dougbot/client/lib/format";
import { isBusiness } from "@dougbot/client/lib/recurrence";
import { BUSINESS_DAYS, type RecurrenceRule, weekdayOfYmd, zonedInstant } from "@dougbot/ui/recurrence";

export { nextLabel, routineZone } from "@dougbot/client/lib/format";
export {
  defaultRule,
  fromApiRule,
  proposedRoutineWhen,
  ruleSentence,
  runLabel,
  toApiRule,
  upcomingLabels,
} from "@dougbot/client/lib/recurrence";
export type { RecurrenceRule };

const pad = (n: number) => String(n).padStart(2, "0");

/** A one-off's moment as a rule ("Uma vez", that day and time in its zone). */
export function onceRule(at: string, timezone: string): RecurrenceRule {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return {
    freq: "once",
    interval: 1,
    times: [`${get("hour")}:${get("minute")}`],
    timezone,
    start: `${get("year")}-${get("month")}-${get("day")}`,
  };
}

/** A one-off rule's instant, as the API takes it. */
export const onceAt = (rule: RecurrenceRule) =>
  zonedInstant(rule.start, rule.times[0] ?? "09:00", rule.timezone).toISOString();

/**
 * The common "when"s the form offers as rows (Repetição, Dia, Horário), each picked from the system's list: the rule
 * reads as one of them, or as `custom` (every 2 weeks, several days or times, an end), which only the phrase says.
 */
export type RulePreset = "once" | "daily" | "business" | "weekly" | "monthly" | "custom";
export const COMMON_RULES: Exclude<RulePreset, "custom">[] = ["once", "daily", "business", "weekly", "monthly"];

export function presetOf(rule: RecurrenceRule): RulePreset {
  if (rule.freq === "once") return "once";
  if ((rule.interval || 1) !== 1 || rule.until || rule.count || rule.times.length !== 1) return "custom";
  if (rule.freq === "daily")
    return isBusiness(rule.byWeekday) ? "business" : rule.byWeekday?.length ? "custom" : "daily";
  if (rule.freq === "weekly") return rule.byWeekday?.length === 1 ? "weekly" : "custom";
  if (rule.freq === "monthly")
    return !rule.byWeekday?.length && rule.byMonthDay?.length === 1 && rule.bySetPos === undefined
      ? "monthly"
      : "custom";
  return "custom";
}

/** The rule as a preset, keeping its time, zone and start; the day it falls on comes from what it had, or its start. */
export function withPreset(rule: RecurrenceRule, preset: Exclude<RulePreset, "custom">): RecurrenceRule {
  const { byWeekday, byMonthDay, bySetPos: _pos, until: _until, count: _count, ...rest } = rule;
  const base: RecurrenceRule = { ...rest, interval: 1, times: [rule.times[0] ?? "09:00"] };
  switch (preset) {
    case "once":
      return { ...base, freq: "once" };
    case "daily":
      return { ...base, freq: "daily" };
    case "business":
      return { ...base, freq: "daily", byWeekday: [...BUSINESS_DAYS] };
    case "weekly":
      return { ...base, freq: "weekly", byWeekday: [byWeekday?.[0] ?? weekdayOfYmd(rule.start)] };
    case "monthly":
      return { ...base, freq: "monthly", byMonthDay: [byMonthDay?.[0] ?? Number(rule.start.slice(8, 10))] };
  }
}

/** The times the Horário row offers: every half hour of the day. */
export const HALF_HOURS = Array.from({ length: 48 }, (_, i) => `${pad(Math.floor(i / 2))}:${i % 2 ? "30" : "00"}`);

/** A one-off task's Horário row: every five minutes of the day (docs/adr/doug-0153-one-off-scheduled-tasks.md). */
export const FIVE_MINUTES = Array.from({ length: 288 }, (_, i) => `${pad(Math.floor(i / 12))}:${pad((i % 12) * 5)}`);

/** How far ahead a one-off task may be set, as the server allows (a year). */
export const ONCE_DAYS_AHEAD = 365;

/** The days a one-off may fall on from the Dia row: today and the next ones, as `YYYY-MM-DD`. */
export const nextDays = (from = new Date(), count = ONCE_DAYS_AHEAD) =>
  Array.from({ length: count }, (_, i) => toYmd(new Date(from.getFullYear(), from.getMonth(), from.getDate() + i)));
