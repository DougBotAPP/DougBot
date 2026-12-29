import {
  BUSINESS_DAYS,
  nextOccurrences,
  type RecurrenceRule,
  type Weekday,
  weekdayOfYmd,
} from "@dougbot/ui/recurrence";
import type { TFunction } from "i18next";
import type { ApiRule, ProposedRoutine } from "../api/types";
import { cronSaid } from "./cron-words";
import { clockHour, joinNames, toYmd } from "./format";
import { timezoneName } from "./routines";

export const isBusiness = (days: Weekday[] | undefined) =>
  Boolean(days && days.length === 5 && BUSINESS_DAYS.every((d) => days.includes(d)));

/** A new rule: today, 09:00, every week on today's weekday. */
export function defaultRule(timezone: string, today = new Date()): RecurrenceRule {
  const start = toYmd(today);
  return { freq: "weekly", interval: 1, byWeekday: [weekdayOfYmd(start)], times: ["09:00"], timezone, start };
}

const REC_DT_CACHE = new Map<string, Intl.DateTimeFormat>();

function recDt(kind: "dm" | "sd" | "sdy" | "rd" | "rt", locale: string, timeZone = ""): Intl.DateTimeFormat {
  const key = `${kind}|${locale}|${timeZone}`;
  let fmt = REC_DT_CACHE.get(key);
  if (!fmt) {
    if (REC_DT_CACHE.size >= 64) REC_DT_CACHE.clear();
    fmt =
      kind === "dm"
        ? new Intl.DateTimeFormat(locale, { day: "numeric", month: "long" })
        : kind === "sd"
          ? new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit" })
          : kind === "sdy"
            ? new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric" })
            : kind === "rd"
              ? new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", timeZone })
              : new Intl.DateTimeFormat(locale, { hour: clockHour(locale), minute: "2-digit", timeZone });
    REC_DT_CACHE.set(key, fmt);
  }
  return fmt;
}

/** "15 de outubro". */
export const dayMonth = (locale: string, ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return recDt("dm", locale).format(new Date(y ?? 2000, (m ?? 1) - 1, d ?? 1));
};

/** "31/12" (with the year when it isn't this one). */
const shortDate = (locale: string, ymd: string, now = new Date()) => {
  const [y, m, d] = ymd.split("-").map(Number);
  const date = new Date(y ?? 2000, (m ?? 1) - 1, d ?? 1);
  return recDt(date.getFullYear() !== now.getFullYear() ? "sdy" : "sd", locale).format(date);
};

/** "A cada 2 semanas, seg e qua, às 09:00 (horário de Brasília), até 31/12". */
export function ruleSentence(
  t: TFunction,
  locale: string,
  rule: RecurrenceRule,
  now = new Date(),
  /** Leave the zone out (the list says it only when it isn't mine). */
  withZone = true,
): string {
  const n = Math.max(1, rule.interval || 1);
  const days = (list: Weekday[]) =>
    joinNames(
      list.map((d) => t(`recurrence.wd.${d}.abbr`)),
      t,
    );
  let head: string;
  switch (rule.freq) {
    case "once":
      head = t("recurrence.s.once", { date: shortDate(locale, rule.start, now) });
      break;
    case "hourly":
      head = t("recurrence.s.hourly", { count: n });
      break;
    case "daily":
      head = isBusiness(rule.byWeekday)
        ? t("recurrence.s.businessDays")
        : rule.byWeekday?.length
          ? days(rule.byWeekday)
          : t("recurrence.s.daily", { count: n });
      break;
    case "weekly":
      head = `${t("recurrence.s.weekly", { count: n })}, ${days(rule.byWeekday?.length ? rule.byWeekday : [weekdayOfYmd(rule.start)])}`;
      break;
    case "monthly": {
      const every = t("recurrence.s.monthly", { count: n });
      if (rule.bySetPos && rule.byWeekday?.length) {
        head =
          isBusiness(rule.byWeekday) && rule.bySetPos === -1
            ? t("recurrence.s.lastBusiness", { every })
            : t("recurrence.s.nth", {
                every,
                nth: rule.bySetPos === -1 ? t("recurrence.last") : t("recurrence.nth", { n: rule.bySetPos }),
                weekday: t(`recurrence.wd.${rule.byWeekday[0] as Weekday}.long`),
              });
      } else {
        const d = rule.byMonthDay?.[0] ?? Number(rule.start.slice(8, 10));
        head = d === -1 ? t("recurrence.s.lastDay", { every }) : t("recurrence.s.monthDay", { every, day: d });
      }
      break;
    }
    case "yearly":
      head = t("recurrence.s.yearly", { count: n, date: dayMonth(locale, rule.start) });
      break;
  }
  const times = [...rule.times].sort();
  const parts = [head];
  if (rule.freq === "hourly") parts.push(t("recurrence.s.from", { time: times[0] ?? "00:00" }));
  else if (times.length) parts.push(t("recurrence.s.at", { times: joinNames(times, t) }));
  let out = withZone ? `${parts.join(", ")} (${timezoneName(rule.timezone, locale)})` : parts.join(", ");
  if (rule.until) out += `, ${t("recurrence.s.until", { date: shortDate(locale, rule.until, now) })}`;
  else if (rule.count) out += `, ${t("recurrence.s.count", { count: rule.count })}`;
  return out;
}

/** A run in its zone: "seg, 20 out · 09:00" (the form's "Próximas"). */
export function runLabel(locale: string, iso: string | Date, timeZone: string): string {
  const d = new Date(iso);
  const date = recDt("rd", locale, timeZone).format(d).replace(/\./g, "").replace(/ de /g, " ");
  const time = recDt("rt", locale, timeZone).format(d);
  return `${date} · ${time}`;
}

/** The next occurrences in the rule's zone, before the server answers with its own. */
export function upcomingLabels(locale: string, rule: RecurrenceRule, from = new Date(), n = 3): string[] {
  return nextOccurrences(rule, from, n).map((d) => runLabel(locale, d, rule.timezone));
}

const POSITIONED = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/;

/** The rule the API sends (positions like "2TU" in `byWeekday`) as the form's. */
export function fromApiRule(r: ApiRule, fallbackStart: string): RecurrenceRule {
  let bySetPos = r.bySetPos ?? undefined;
  const byWeekday = (r.byWeekday ?? []).flatMap((w) => {
    const m = POSITIONED.exec(w);
    if (!m) return [];
    if (m[1]) bySetPos = Number(m[1]);
    return [m[2] as Weekday];
  });
  return {
    freq: r.freq,
    interval: Math.max(1, r.interval ?? 1),
    ...(byWeekday.length ? { byWeekday } : {}),
    ...(r.byMonthDay?.length && !(r.freq === "yearly") ? { byMonthDay: r.byMonthDay } : {}),
    ...(bySetPos ? { bySetPos } : {}),
    times: r.times?.length ? r.times : ["09:00"],
    timezone: r.timezone,
    start: r.start ?? fallbackStart,
    until: r.until ?? null,
    count: r.count ?? null,
  };
}

/** The form's rule as the API takes it (what is sent, never a phrase). */
export function toApiRule(rule: RecurrenceRule): ApiRule {
  const base: ApiRule = {
    freq: rule.freq,
    interval: rule.interval,
    times: rule.times,
    timezone: rule.timezone,
    start: rule.start,
    until: rule.until ?? null,
    count: rule.count ?? null,
  };
  if (rule.freq === "monthly" && rule.bySetPos && rule.byWeekday?.length === 1)
    return { ...base, byWeekday: [`${rule.bySetPos}${rule.byWeekday[0]}`] };
  if (rule.freq === "yearly") {
    const [, m, d] = rule.start.split("-").map(Number);
    return { ...base, byMonth: [m ?? 1], byMonthDay: [d ?? 1] };
  }
  return {
    ...base,
    ...(rule.byWeekday?.length ? { byWeekday: rule.byWeekday } : {}),
    ...(rule.byMonthDay?.length ? { byMonthDay: rule.byMonthDay } : {}),
    ...(rule.bySetPos ? { bySetPos: rule.bySetPos } : {}),
  };
}

/**
 * When a proposed agent's routine runs, in the reader's words: its rule, else its cron said in words where a sentence
 * says it (`cronSaid`: an hour range, a step of the month's days), else the schedule as the agent wrote it.
 */
export const proposedRoutineWhen = (
  t: TFunction,
  locale: string,
  r: Pick<ProposedRoutine, "rule" | "cron" | "schedule">,
  now = new Date(),
  /** False when the routine will run in the reader's own zone, whatever zone the rule was read in. */
  withZone = true,
) =>
  r.rule
    ? ruleSentence(t, locale, fromApiRule(r.rule, toYmd(now)), now, withZone)
    : (cronSaid(t, r.cron) ?? r.schedule);

/** The form previews its current rule while the server is working, never the previous rule's answer. */
export function upcomingRuns(rule: RecurrenceRule, described?: string[], now = new Date()) {
  return described?.slice(0, 3) ?? nextOccurrences(rule, now, 3).map((d) => d.toISOString());
}

/** Format each execution in both zones. Comparing today's offsets would miss daylight saving changes. */
export function runClocks(locale: string, runs: string[], zone: string | undefined, localZone: string) {
  const key = (name: string) => (name === "Etc/UTC" ? "UTC" : name);
  if (!zone || !runs.length || key(zone) === key(localZone)) return null;
  const own = recDt("rt", locale, zone);
  const local = recDt("rt", locale, localZone);
  if (own.resolvedOptions().timeZone === local.resolvedOptions().timeZone) return null;
  const there = recDt("rd", locale, zone);
  const here = recDt("rd", locale, localZone);
  const short = (day: string) => day.replace(/\./g, "").replace(/ de /g, " ");
  return {
    zone: timezoneName(zone, locale),
    localZone: timezoneName(localZone, locale),
    rows: runs.map((iso) => {
      const at = new Date(iso);
      const day = short(there.format(at));
      const localDay = short(here.format(at));
      return {
        iso,
        day,
        time: own.format(at),
        localTime: local.format(at),
        localDay: localDay === day ? null : localDay,
      };
    }),
  };
}
