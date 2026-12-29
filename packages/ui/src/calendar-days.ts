/** The largest plan sent in a single agenda edit. */
export const AGENDA_MOVES_MAX = 60;

/** A PostgreSQL calendar day in the four-digit format exchanged by issues and plans. */
export function isTaskDay(day: string) {
  const d = new Date(`${day}T00:00:00Z`);
  return !day.startsWith("0000") && Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

/** Local calendar fields. Date's numeric constructor treats years 0–99 as 1900–1999. */
export function localDate(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0) {
  if (year < 0 || year >= 100) return new Date(year, month, day, hour, minute, second, ms);
  const date = new Date(0);
  date.setFullYear(year, month, day);
  date.setHours(hour, minute, second, ms);
  return date;
}

/** Date.UTC maps 0..99 to 1900..1999. Set the full year before normalizing overflowing time fields. */
export function utcMillis(year: number, month: number, day: number, hour = 0, minute = 0, second = 0) {
  if (year < 0 || year >= 100) return Date.UTC(year, month, day, hour, minute, second);
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date.setUTCHours(hour, minute, second);
}

export const isoDay = (year: number, month: number, day: number) =>
  `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
export const ymd = (d: Date) => isoDay(d.getFullYear(), d.getMonth() + 1, d.getDate());

export const addDays = (d: Date, n: number) => localDate(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** Six weeks containing the month, starting on Sunday (0) or Monday (1). */
export function monthGrid(month: Date, weekStart: 0 | 1 = 1): Date[] {
  const first = localDate(month.getFullYear(), month.getMonth(), 1);
  const offset = (first.getDay() + 7 - weekStart) % 7;
  return Array.from({ length: 42 }, (_, i) => addDays(first, i - offset));
}
