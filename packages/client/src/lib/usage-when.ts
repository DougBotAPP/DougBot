import type { TFunction } from "i18next";
import { daysBetween, formatShortDate, formatTime } from "./format";

/**
 * Leaf helpers for formatting when a plan or budget resets, shared by chat wait notes, usage queues, and limit alerts
 * without pulling `plan-usage.ts` or provider catalogs into those call sites.
 */

// Cached Intl formatters pin their timezone at creation; projecting local calendar fields onto UTC keeps them accurate
// across DST transitions and runtime timezone changes (same approach as `./format`).
function localClock(date: Date) {
  const clock = new Date(0);
  clock.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  clock.setUTCHours(date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds());
  return clock;
}

const shortWeekdayFormats = /* @__PURE__ */ new Map<string, Intl.DateTimeFormat>();
const longWeekdayFormats = /* @__PURE__ */ new Map<string, Intl.DateTimeFormat>();
const dayMonthFormats = /* @__PURE__ */ new Map<string, Intl.DateTimeFormat>();

function dateFormat(cache: Map<string, Intl.DateTimeFormat>, locale: string, options: Intl.DateTimeFormatOptions) {
  let fmt = cache.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options });
    cache.set(locale, fmt);
  }
  return fmt;
}

/** When a window resets, in the viewer's time zone: the time today, the weekday this week, else the date. */
export function resetWhen(locale: string, iso: string, now: Date): { day: string | null; time: string } {
  const time = formatTime(locale, iso);
  const ahead = -daysBetween(iso, now);
  if (ahead <= 0) return { day: null, time };
  const day =
    ahead < 7
      ? dateFormat(shortWeekdayFormats, locale, { weekday: "short" })
          .format(localClock(new Date(iso)))
          .replace(/\.$/, "")
      : formatShortDate(locale, iso);
  return { day, time };
}

/**
 * When a waiting agent goes on, in the reader's zone, as a note says it ("às 15:40", "sexta às 10:00",
 * "em 1º de dezembro"): the time today, the weekday this week, else the date.
 */
export function usageWhen(t: TFunction, locale: string | undefined, iso: string, now = new Date()): string {
  const loc = locale ?? "en";
  const ahead = -daysBetween(iso, now);
  const time = formatTime(loc, iso);
  if (ahead <= 0) return t("chat.usageWhen.at", { time });
  if (ahead < 7) {
    const day = dateFormat(longWeekdayFormats, loc, { weekday: "long" })
      .format(localClock(new Date(iso)))
      .replace(/-feira$/, "");
    return t("chat.usageWhen.on", { day, time });
  }
  const date = dateFormat(dayMonthFormats, loc, { day: "numeric", month: "long" }).format(localClock(new Date(iso)));
  return t("chat.usageWhen.date", { date: loc.startsWith("pt") ? date.replace(/^1 /, "1º ") : date });
}
