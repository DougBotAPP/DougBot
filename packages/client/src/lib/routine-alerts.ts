import type { TFunction } from "i18next";
import type { AppNotification } from "../api/types";
import { daysBetween, localDay } from "./team-agenda";

/**
 * What a routine found that needs me (docs/adr/doug-0165-routine-alerts.md, addendum 2026-12-16). Its row opens the
 * message the routine posted about it; one it only filed on Início has no message, and opens as its own words.
 */
export const alertAlone = (n: Pick<AppNotification, "kind" | "source">): boolean =>
  n.kind === "routine_alert" &&
  !n.source.messageId &&
  !n.source.approvalId &&
  n.source.issueNumber == null &&
  !n.source.boardId &&
  !n.source.artifactId;

const MAX_ALERT_FORMATS = 32;
const nearDayFormats = new Map<string, Intl.DateTimeFormat>();

function nearDayFormat(locale: string): Intl.DateTimeFormat {
  let fmt = nearDayFormats.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", timeZone: "UTC" });
    if (nearDayFormats.size >= MAX_ALERT_FORMATS) {
      const oldest = nearDayFormats.keys().next().value;
      if (oldest !== undefined) nearDayFormats.delete(oldest);
    }
    nearDayFormats.set(locale, fmt);
  }
  return fmt;
}

/** A day near now in words ("hoje", "amanhã"), else the weekday and its number. */
export function nearDay(t: TFunction, locale: string, day: string, today: string): string {
  const away = daysBetween(today, day);
  if (away === 0) return t("home.agenda.todayShort");
  if (away === 1) return t("home.agenda.tomorrowShort");
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  return nearDayFormat(locale).format(new Date(Date.UTC(y, m - 1, d, 12)));
}

/** By when an alert must be dealt with ("Até hoje", "Era para qua., 10"); null with no deadline. */
export function alertDue(
  t: TFunction,
  locale: string,
  dueAt: string | null | undefined,
  now = new Date(),
): { text: string; late: boolean } | null {
  if (!dueAt || Number.isNaN(Date.parse(dueAt))) return null;
  const today = localDay(now);
  const day = localDay(new Date(dueAt));
  const late = day < today;
  return { text: t(late ? "home.agenda.wasDue" : "home.agenda.by", { when: nearDay(t, locale, day, today) }), late };
}
