import { clockHour, dateFormat } from "@dougbot/client/lib/format";
import { perLocale } from "@dougbot/i18n/format";
import { whenKind } from "./logic";

export const whenFormatsOf = perLocale((locale) => ({
  time: dateFormat(locale, { hour: clockHour(locale), minute: "2-digit" }),
  weekday: dateFormat(locale, { weekday: "short" }),
  date: dateFormat(locale, { day: "numeric", month: "short" }),
  day: dateFormat(locale, { weekday: "long", day: "numeric", month: "long" }),
}));

/** A short label depends on today's local date and the offset at the event, which may differ after travel. */
export function shortCache(formats: ReturnType<typeof whenFormatsOf>, yesterday: string) {
  const labels = new Map<string, { day: number; offset: number; text: string }>();
  return (iso: string, now = new Date()) => {
    if (!iso) return "";
    const day = Math.floor((now.getTime() - now.getTimezoneOffset() * 60_000) / 86_400_000);
    const date = new Date(iso);
    const offset = date.getTimezoneOffset();
    const prior = labels.get(iso);
    if (prior?.day === day && prior.offset === offset) return prior.text;
    const kind = whenKind(iso, now);
    const text =
      kind === "yesterday"
        ? yesterday
        : kind === "time"
          ? formats.time.format(date)
          : formats[kind].format(date).replace(".", "");
    if (labels.size >= 512) labels.clear();
    labels.set(iso, { day, offset, text });
    return text;
  };
}
