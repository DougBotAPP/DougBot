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
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      day: "2-digit",
      month: "2-digit",
      hour: "numeric",
      minute: "2-digit",
      hourCycle: "h23",
      ...(timeZone ? { timeZone } : {}),
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  const hour = Number(parts.hour);
  const minute = parts.minute ?? "00";
  if (pt) return `${parts.day}/${parts.month} ${hour}h${minute === "00" ? "" : minute}`;
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const ampm = hour < 12 ? "am" : "pm";
  return `${Number(parts.month)}/${Number(parts.day)} ${h12}${minute === "00" ? "" : `:${minute}`}${ampm}`;
}
