import { dateTimeFormat } from "@/lib/intl-cache";

/**
 * A post's date in the Portal list's one short line ("3 com o cliente · próximo 21/11 10h"): day and month as digits
 * and the hour as people say it, in the reader's language; a date with no time keeps only the day. Pure, so it is
 * unit-tested. `value` is a post's date as the portal says it: `YYYY-MM-DD`, or an ISO time with its offset.
 */
export function shortWhen(lang: string | undefined, value: string, timeZone?: string): string {
  const pt = !lang || lang.startsWith("pt");
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) return pt ? `${day[3]}/${day[2]}` : `${Number(day[2])}/${Number(day[3])}`;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const fmt = dateTimeFormat(
    "en-US",
    timeZone
      ? { day: "2-digit", month: "2-digit", hour: "numeric", minute: "2-digit", hourCycle: "h23", timeZone }
      : { day: "2-digit", month: "2-digit", hour: "numeric", minute: "2-digit", hourCycle: "h23" },
  );
  let pDay = "";
  let pMonth = "";
  let pHour = "0";
  let pMinute = "00";
  for (const p of fmt.formatToParts(at)) {
    if (p.type === "day") pDay = p.value;
    else if (p.type === "month") pMonth = p.value;
    else if (p.type === "hour") pHour = p.value;
    else if (p.type === "minute") pMinute = p.value;
  }
  const hour = Number(pHour);
  if (pt) return `${pDay}/${pMonth} ${hour}h${pMinute === "00" ? "" : pMinute}`;
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const ampm = hour < 12 ? "am" : "pm";
  return `${Number(pMonth)}/${Number(pDay)} ${h12}${pMinute === "00" ? "" : `:${pMinute}`}${ampm}`;
}
