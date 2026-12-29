/**
 * Excel's date serials (ADR 0196): a date is the number of days since 1899-12-30 in the 1900 system and a time is the
 * fraction of a day. Excel's fake 1900-02-29 (serial 60) is kept, so serials agree with every imported file and with
 * Excel's own formulas: serial 1 is 1900-01-01, 61 is 1900-03-01.
 */

const DAY_MS = 86_400_000;
/** Days from proleptic Gregorian 0000-03-01 to 1899-12-30 (719,468 - 25,569). */
const EPOCH_SHIFT = 693_899;
/** 1970-01-01 as days since 1899-12-30; JS Date covers ±100,000,000 days around it. */
const UNIX_EPOCH_DAYS = 25_569;
const MAX_JS_DATE_DAYS = 100_000_000;

/** 9999-12-31, the last date Excel shows. */
export const MAX_DATE_SERIAL = 2_958_465;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Days in a month (1–12) of a year. */
export function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return MONTH_DAYS[month - 1] ?? 30;
}

/** Proleptic Gregorian civil date (month 1–12, day 1–31) to days since 1899-12-30 (Howard Hinnant's algorithm). */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month > 2 ? month - 3 : month + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - EPOCH_SHIFT;
}

/** Days since 1899-12-30 to proleptic Gregorian civil date (Howard Hinnant's algorithm). */
function civilFromDays(shifted: number, weekday: number): SerialDate {
  if (shifted > 0 && shifted < 5_000_000) {
    const z = shifted + EPOCH_SHIFT;
    const era = (z / 146_097) | 0;
    const doe = z - era * 146_097;
    const yoe = ((doe - ((doe / 1460) | 0) + ((doe / 36_524) | 0) - ((doe / 146_096) | 0)) / 365) | 0;
    const y = yoe + era * 400;
    const doy = doe - (365 * yoe + (yoe >> 2) - ((yoe / 100) | 0));
    const mp = ((5 * doy + 2) / 153) | 0;
    const day = doy - (((153 * mp + 2) / 5) | 0) + 1;
    const month = mp < 10 ? mp + 3 : mp - 9;
    return { year: month <= 2 ? y + 1 : y, month, day, weekday };
  }
  if (!Number.isFinite(shifted) || Math.abs(shifted - UNIX_EPOCH_DAYS) > MAX_JS_DATE_DAYS) {
    return { year: Number.NaN, month: Number.NaN, day: Number.NaN, weekday };
  }
  const z = shifted + EPOCH_SHIFT;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: month <= 2 ? y + 1 : y, month, day, weekday };
}

/**
 * The serial of a date. Months and days out of range roll over like JavaScript's Date (month 13 is January of the
 * next year, day 0 the last day of the month before), which is also what Excel's DATE does with them.
 */
export function dateSerial(year: number, month: number, day: number): number {
  if (year === 1900 && month === 2 && day === 29) return 60;
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return Number.NaN;
  const y0 = Math.trunc(year);
  const m0 = Math.trunc(month - 1);
  const d0 = Math.trunc(day);
  if (y0 >= 0 && y0 <= 9999 && m0 >= 0 && m0 < 12 && d0 >= -100_000 && d0 <= 100_000) {
    const y = m0 < 2 ? y0 - 1 : y0;
    const era = y >= 0 ? (y / 400) | 0 : Math.floor(y / 400);
    const yoe = y - era * 400;
    const mp = m0 >= 2 ? m0 - 2 : m0 + 10;
    const doy = (((153 * mp + 2) / 5) | 0) + d0 - 1;
    const doe = yoe * 365 + (yoe >> 2) - ((yoe / 100) | 0) + doy;
    const days = era * 146_097 + doe - EPOCH_SHIFT;
    return days < 61 ? days - 1 : days;
  }
  const q = Math.floor(m0 / 12);
  const yr = y0 + q;
  const mo = m0 - q * 12 + 1;
  const days = daysFromCivil(yr, mo, 1) + (d0 - 1);
  if (Math.abs(days - UNIX_EPOCH_DAYS) > MAX_JS_DATE_DAYS) return Number.NaN;
  return days < 61 ? days - 1 : days;
}

export interface SerialDate {
  year: number;
  month: number;
  day: number;
  /** 0 is Sunday, by Excel's count (so serials before 1900-03-01 keep Excel's weekdays too). */
  weekday: number;
}

/** The date part of a serial: day 0 is Excel's "1900-01-00", and 60 its 1900-02-29. */
export function serialDate(serial: number): SerialDate {
  const days = Math.floor(serial);
  const weekday = (((days + 6) % 7) + 7) % 7;
  if (days === 60) return { year: 1900, month: 2, day: 29, weekday };
  if (days === 0) return { year: 1900, month: 1, day: 0, weekday };
  return civilFromDays(days < 60 ? days + 1 : days, weekday);
}

/** A time of day as the fraction of a day. */
export function timeSerial(hour: number, minute: number, second: number, ms = 0): number {
  return (hour * 3_600_000 + minute * 60_000 + second * 1000 + ms) / DAY_MS;
}

export interface SerialTime {
  hour: number;
  minute: number;
  second: number;
  ms: number;
}

/** The time of day of a serial, to the nearest millisecond. */
export function serialTime(serial: number): SerialTime {
  const days = Math.floor(serial);
  let ms = Math.round((serial - days) * DAY_MS);
  if (ms >= DAY_MS) ms = DAY_MS - 1;
  const hour = Math.floor(ms / 3_600_000);
  ms -= hour * 3_600_000;
  const minute = Math.floor(ms / 60_000);
  ms -= minute * 60_000;
  const second = Math.floor(ms / 1000);
  return { hour, minute, second, ms: ms - second * 1000 };
}

/**
 * The same day `months` later (or earlier), on the month's last day when it is shorter (31 Jan + 1 month = 28 or 29
 * Feb), as Excel's EDATE and the fill handle do. The time of day is kept.
 */
export function addMonths(serial: number, months: number): number {
  const { year, month, day } = serialDate(serial);
  const index = year * 12 + (month - 1) + months;
  const y = Math.floor(index / 12);
  const m = index - y * 12 + 1;
  const time = serial - Math.floor(serial);
  return dateSerial(y, m, Math.min(Math.max(day, 1), daysInMonth(y, m))) + time;
}
