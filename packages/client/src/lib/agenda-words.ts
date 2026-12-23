import type { TFunction } from "i18next";
import type { AgendaTask, TaskRepeat } from "../api/types";
import { atMinutes, daysLate, missedAt } from "./agenda";
import { shortDay } from "./calendar";
import { dateOnly, formatTime, relativeDay, toYmd, upperFirst } from "./format";

/** The Agenda's days and times in words (docs/adr/doug-0222-agenda.md), the same on the web and the phone. */

/** "Hoje", "Amanhã", "Sex, 25 dez". */
export function dayWords(locale: string, ymd: string, now: Date) {
  const days = Math.round((dateOnly(ymd).getTime() - dateOnly(toYmd(now)).getTime()) / 86_400_000);
  return upperFirst(days === 0 || days === 1 ? relativeDay(locale, days) : shortDay(locale, dateOnly(ymd)), locale);
}

/** "Hoje às 16:00", or the day alone. */
export function whenWords(t: TFunction, locale: string, ymd: string, minutes: number | null, now: Date) {
  const day = dayWords(locale, ymd, now);
  if (minutes === null) return day;
  return t("agenda.write.dayAt", { day, time: formatTime(locale, atMinutes(ymd, minutes).toISOString()) });
}

/** Why a task is late, or that its time went by, or null. */
export function lateWords(t: TFunction, locale: string, task: AgendaTask, now: Date) {
  const late = daysLate(task, toYmd(now));
  if (late === 1) return t("agenda.day.yesterday");
  if (late > 1) return t("agenda.day.late", { count: late });
  const missed = missedAt(task, now);
  return missed && toYmd(missed) === toYmd(now)
    ? t("agenda.day.missed", { time: formatTime(locale, missed.toISOString()) })
    : null;
}

const WORKWEEK = "MO,TU,WE,TH,FR";

/**
 * A task's repeat as a routine's rule, for each app's `ruleSentence`: Monday to Friday reads as one, and no times (a
 * task comes back on a day, and its hour is said beside it).
 */
export function repeatRule(rule: TaskRepeat) {
  const work = rule.freq === "weekly" && (rule.interval ?? 1) === 1 && rule.byWeekday?.join(",") === WORKWEEK;
  return { ...rule, freq: work ? ("daily" as const) : rule.freq, start: rule.start ?? toYmd(new Date()), times: [] };
}
