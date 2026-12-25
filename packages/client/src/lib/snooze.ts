import { toYmd } from "./format";

export function validSnooze(at: Date, now = Date.now()) {
  const wait = at.getTime() - now;
  return wait > 0 && wait <= 365 * 86_400_000;
}

export const snoozeFields = (date: Date) => ({
  day: toYmd(date),
  time: [date.getHours(), date.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":"),
});

/** Local wall time. Reject dates JS rolls forward, including times skipped when the clocks change. */
export function customSnooze(day: string, time: string, now = Date.now()) {
  const at = new Date(`${day}T${time}`);
  if (!validSnooze(at, now)) return null;
  const local = snoozeFields(at);
  return local.day === day && local.time === time ? at : null;
}
