import { dayClock, parseCron, zonedParts } from "./cron";
import { ValidationError } from "./errors";
import { isScheduleDate } from "./schedule-reader";

/**
 * Recurrence rules (RRULE-like, as JSON) for routines and calendar events.
 * Evaluated on local dates and wall-clock times in the rule's time zone, so
 * "every Monday at 9am" stays at 9:00 across DST. Cron can't say "every 2
 * weeks" or "last business day of the month"; these rules can.
 */
export type Weekday = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";
export type Freq = "hourly" | "daily" | "weekly" | "monthly" | "yearly";

export interface ScheduleRule {
  freq: Freq;
  /** Every n periods (default 1). */
  interval?: number;
  /** Days of the week; in monthly/yearly rules they may carry a position: "2TU" (2nd Tuesday), "-1FR" (last Friday). */
  byWeekday?: string[];
  /** Days of the month, 1..31; negative from the end (-1 = last day). */
  byMonthDay?: number[];
  /** Months, 1..12 (yearly). */
  byMonth?: number[];
  /** Picks among the days a month rule matched: 1 = first, -1 = last ("last business day"). One or several. */
  bySetPos?: number | number[];
  /** Wall-clock time(s), "HH:MM" (hourly: only the minutes count). */
  time?: string;
  times?: string[];
  /** IANA time zone the dates and times are in. */
  timezone: string;
  /** First day ("YYYY-MM-DD"): intervals count from here. */
  start?: string;
  /** Last day, inclusive ("YYYY-MM-DD"). */
  until?: string | null;
  /** At most this many occurrences, counted from `start`. */
  count?: number | null;
}

const WEEKDAYS: Weekday[] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const FREQS: Freq[] = ["hourly", "daily", "weekly", "monthly", "yearly"];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_SPEC = /^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/;

const dayNumber = (y: number, m: number, d: number) => Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
const fromDayNumber = (n: number) => {
  const dt = new Date(n * 86_400_000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), weekday: dt.getUTCDay() };
};
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const parseDate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  return dayNumber(y, m, d);
};
export const localDate = (instant: Date, timezone: string) => {
  const p = zonedParts(instant, timezone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
};
const toDateString = (n: number) => {
  const { y, m, d } = fromDayNumber(n);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
};

/** Checks a rule and fills the defaults (`interval`, `start` = today in its zone, `times`). */
export function normalizeRule(input: ScheduleRule, now = new Date()): ScheduleRule {
  const rule = { ...input };
  if (rule.until === null) delete rule.until;
  if (rule.count === null) delete rule.count;
  if (typeof rule.bySetPos === "number") rule.bySetPos = [rule.bySetPos];
  if (!FREQS.includes(rule.freq)) throw new ValidationError("Unknown frequency", "schedule.unknown_freq");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: rule.timezone });
  } catch {
    throw new ValidationError("Unknown time zone", "schedule.unknown_timezone", { timezone: rule.timezone });
  }
  const interval = rule.interval ?? 1;
  if (!Number.isInteger(interval) || interval < 1 || interval > 1000)
    throw new ValidationError("Invalid interval", "schedule.invalid_interval");
  rule.interval = interval;
  const times = rule.times ?? (rule.time ? [rule.time] : ["09:00"]);
  if (times.length === 0 || times.length > 24 || times.some((t) => !TIME.test(t))) {
    throw new ValidationError("Invalid time (use HH:MM)", "schedule.invalid_time");
  }
  rule.times = [...new Set(times)].sort();
  delete rule.time;
  for (const w of rule.byWeekday ?? []) {
    const m = DAY_SPEC.exec(w);
    if (!m) throw new ValidationError(`Invalid weekday: ${w}`, "schedule.invalid_weekday", { value: w });
    if (m[1] && rule.freq !== "monthly" && rule.freq !== "yearly") {
      throw new ValidationError(
        "Positions like 2nd Tuesday only work monthly or yearly",
        "schedule.position_needs_month",
      );
    }
  }
  for (const d of rule.byMonthDay ?? []) {
    if (!Number.isInteger(d) || d === 0 || d < -31 || d > 31)
      throw new ValidationError("Invalid day of the month", "schedule.invalid_month_day");
  }
  for (const m of rule.byMonth ?? []) {
    if (!Number.isInteger(m) || m < 1 || m > 12) throw new ValidationError("Invalid month", "schedule.invalid_month");
  }
  for (const p of setPos(rule)) {
    if (!Number.isInteger(p) || p === 0 || p < -31 || p > 31)
      throw new ValidationError("Invalid position", "schedule.invalid_position");
  }
  rule.start = rule.start ? rule.start.slice(0, 10) : localDate(now, rule.timezone);
  if (!isScheduleDate(rule.start)) throw new ValidationError("Invalid start date", "schedule.invalid_start");
  if (rule.until !== undefined) {
    rule.until = rule.until.slice(0, 10);
    if (!isScheduleDate(rule.until)) throw new ValidationError("Invalid end date", "schedule.invalid_until");
    if (rule.until < rule.start)
      throw new ValidationError("The end date is before the start", "schedule.until_before_start");
  }
  if (rule.count !== undefined && (!Number.isInteger(rule.count) || rule.count < 1 || rule.count > 10_000)) {
    throw new ValidationError("Invalid number of times", "schedule.invalid_count");
  }
  for (const k of ["byWeekday", "byMonthDay", "byMonth", "bySetPos"] as const) {
    if (rule[k] && (rule[k] as unknown[]).length === 0) delete rule[k];
  }
  return rule;
}

const setPos = (rule: Pick<ScheduleRule, "bySetPos">) =>
  rule.bySetPos === undefined ? [] : typeof rule.bySetPos === "number" ? [rule.bySetPos] : rule.bySetPos;

/** Days of month (y, m) a monthly/yearly rule picks, sorted. */
function monthDays(rule: ScheduleRule, y: number, m: number, startDay: number) {
  const dim = daysIn(y, m);
  let days: number[];
  const all = Array.from({ length: dim }, (_, i) => i + 1);
  const byMonthDay = rule.byMonthDay?.map((v) => (v > 0 ? v : dim + 1 + v)).filter((v) => v >= 1 && v <= dim);
  let byWeekday: number[] | null = null;
  if (rule.byWeekday) {
    const set = new Set<number>();
    for (const spec of rule.byWeekday) {
      const [, pos, code] = DAY_SPEC.exec(spec) as unknown as [string, string | undefined, Weekday];
      const wd = WEEKDAYS.indexOf(code);
      const matching = all.filter((d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay() === wd);
      if (!pos) for (const d of matching) set.add(d);
      else {
        const n = Number(pos);
        const pick = n > 0 ? matching[n - 1] : matching[matching.length + n];
        if (pick) set.add(pick);
      }
    }
    byWeekday = [...set];
  }
  if (byMonthDay && byWeekday) days = byMonthDay.filter((d) => (byWeekday as number[]).includes(d));
  else if (byMonthDay) days = byMonthDay;
  else if (byWeekday) days = byWeekday;
  else days = startDay <= dim ? [startDay] : [];
  days = [...new Set(days)].sort((a, b) => a - b);
  if (rule.bySetPos !== undefined) {
    const picked = setPos(rule)
      .map((p) => (p > 0 ? days[p - 1] : days[days.length + p]))
      .filter((d) => d !== undefined);
    days = [...new Set(picked as number[])].sort((a, b) => a - b);
  }
  return days;
}

function cachedMonth(cache: Map<string, number[]>, rule: ScheduleRule, y: number, m: number, startDay: number) {
  const key = `${y}-${m}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const days = monthDays(rule, y, m, startDay);
  cache.set(key, days);
  return days;
}

type DayParts = ReturnType<typeof fromDayNumber>;

type DayMatchContext = {
  startN: number;
  start: DayParts;
  startMonday: number;
  untilN: number;
  interval: number;
  plainDays: number[] | undefined;
  weeklyDays: number[];
  yearlyMonths: number[];
  cache: Map<string, number[]>;
};

/** Whether a local day is one of the rule's days. */
function matchesDay(rule: ScheduleRule, n: number, day: DayParts, ctx: DayMatchContext) {
  if (n < ctx.startN || n > ctx.untilN) return false;
  const { y, m, d, weekday } = day;
  switch (rule.freq) {
    case "hourly":
    case "daily":
      if (rule.freq === "daily" && (n - ctx.startN) % ctx.interval !== 0) return false;
      if (ctx.plainDays && !ctx.plainDays.includes(weekday)) return false;
      if (rule.byMonthDay) {
        const dim = daysIn(y, m);
        if (!rule.byMonthDay.some((v) => (v > 0 ? v : dim + 1 + v) === d)) return false;
      }
      return true;
    case "weekly": {
      const monday = n - ((weekday + 6) % 7);
      if (((monday - ctx.startMonday) / 7) % ctx.interval !== 0) return false;
      return ctx.weeklyDays.includes(weekday);
    }
    case "monthly": {
      if ((y * 12 + m - (ctx.start.y * 12 + ctx.start.m)) % ctx.interval !== 0) return false;
      return cachedMonth(ctx.cache, rule, y, m, ctx.start.d).includes(d);
    }
    case "yearly": {
      if ((y - ctx.start.y) % ctx.interval !== 0) return false;
      if (!ctx.yearlyMonths.includes(m)) return false;
      return cachedMonth(ctx.cache, rule, y, m, ctx.start.d).includes(d);
    }
  }
}

/** In local order, counted from the start of the series even when the window opens later. */
export function* ruleTimes(rule: ScheduleRule, from: Date, to?: Date) {
  const startN = parseDate(rule.start ?? localDate(from, rule.timezone));
  const untilN = rule.until ? parseDate(rule.until) : Number.POSITIVE_INFINITY;
  const firstN = rule.count ? startN : Math.max(startN, parseDate(localDate(from, rule.timezone)));
  const lastN = Math.min(
    to ? parseDate(localDate(to, rule.timezone)) + 1 : Number.POSITIVE_INFINITY,
    untilN,
    firstN + 366 * 12,
  );
  const start = fromDayNumber(startN);
  const startMonday = startN - ((start.weekday + 6) % 7);
  const interval = rule.interval ?? 1;
  const plainDays = rule.byWeekday?.map((w) => WEEKDAYS.indexOf(w.slice(-2) as Weekday));
  const ctx: DayMatchContext = {
    startN,
    start,
    startMonday,
    untilN,
    interval,
    plainDays,
    weeklyDays: plainDays ?? [start.weekday],
    yearlyMonths: rule.byMonth ?? [start.m],
    cache: new Map<string, number[]>(),
  };
  const times = (rule.times ?? ["09:00"]).map((t) => t.split(":").map(Number) as [number, number]);
  times.sort(([a, b], [c, d]) => a - c || b - d);
  const hourly = rule.freq === "hourly";
  const [h0, minute] = times[0] ?? [0, 0];
  const slots = hourly ? Array.from({ length: 24 }, (_, h) => [h, minute] as const) : times;
  let seen = 0;
  let previous = Number.NEGATIVE_INFINITY;
  for (let n = firstN; n <= lastN; n++) {
    const day = fromDayNumber(n);
    if (!matchesDay(rule, n, day, ctx)) continue;
    const clock = dayClock(day.y, day.m, day.d, rule.timezone);
    for (const [h, mi] of slots) {
      if (hourly) {
        const index = (n - startN) * 24 + h - h0;
        if (index < 0 || index % interval !== 0) continue;
      }
      const at = clock(h, mi);
      // Slots in the same gap merge, including for the series count.
      if (!at || at.getTime() <= previous) continue;
      if (to && at >= to) return;
      previous = at.getTime();
      if (at >= from) yield at;
      if (rule.count && ++seen >= rule.count) return;
    }
  }
}

/** Occurrences in [from, to), at most `limit`. */
export function ruleOccurrences(rule: ScheduleRule, from: Date, to: Date, limit = 500): Date[] {
  return takeTimes(ruleTimes(rule, from, to), limit);
}

export function takeTimes(times: Iterable<Date>, limit: number): Date[] {
  const out: Date[] = [];
  if (limit <= 0) return out;
  for (const at of times) {
    out.push(at);
    if (out.length >= limit) break;
  }
  return out;
}

/** The first occurrence strictly after `after`, or null when the series ended. */
export function nextOccurrence(rule: ScheduleRule, after: Date): Date | null {
  for (const at of ruleTimes(rule, after)) if (at > after) return at;
  return null;
}

/** The same rule ending the day before `date` (for "this and the following"); null when nothing would be left. */
export function endRuleBefore(rule: ScheduleRule, date: string): ScheduleRule | null {
  const until = toDateString(parseDate(date) - 1);
  if (rule.start && until < rule.start) return null;
  const { count: _c, ...rest } = rule;
  return { ...rest, until: rule.until && rule.until < until ? rule.until : until };
}

const WORKDAYS = ["MO", "TU", "WE", "TH", "FR"];

/** English names of the zones people use most (the app shows its own, translated). */
const ZONE_NAMES: Record<string, string> = {
  "America/Sao_Paulo": "Brasília time",
  "America/Manaus": "Amazonas time",
  "America/Fortaleza": "Fortaleza time",
  "America/Recife": "Recife time",
  "America/Belem": "Belém time",
  "America/Cuiaba": "Cuiabá time",
  "America/Rio_Branco": "Acre time",
  "America/Noronha": "Fernando de Noronha time",
};

/** "Brasília time", "UTC" or the IANA name. */
export const timezoneName = (tz: string) => (tz === "UTC" || tz === "Etc/UTC" ? "UTC" : (ZONE_NAMES[tz] ?? tz));

/** [1,2,3,4,5,0] → "0,1-5" (runs of 3 or more as ranges, like people write cron). */
function cronList(values: number[]) {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && (sorted[j + 1] as number) === (sorted[j] as number) + 1) j++;
    parts.push(j - i >= 2 ? `${sorted[i]}-${sorted[j]}` : sorted.slice(i, j + 1).join(","));
    i = j + 1;
  }
  return parts.join(",");
}

/** The cron of a rule when cron can say it (interval 1, plain days, no positions or limits); else null. */
export function ruleToCron(rule: ScheduleRule): string | null {
  const n = rule.interval ?? 1;
  const times = (rule.times ?? []).map((t) => t.split(":").map(Number) as [number, number]);
  if (rule.until || rule.count || rule.bySetPos !== undefined) return null;
  if ((rule.byWeekday ?? []).some((w) => w.length !== 2)) return null;
  if ((rule.byMonthDay ?? []).some((d) => d < 0)) return null;
  const dows = rule.byWeekday ? cronList(rule.byWeekday.map((w) => WEEKDAYS.indexOf(w as Weekday))) : "*";
  if (rule.freq === "hourly") {
    if (24 % n !== 0 || (times[0]?.[0] ?? 0) % n !== 0 || rule.byMonthDay) return null;
    const minute = times[0]?.[1] ?? 0;
    return `${minute} ${n === 1 ? "*" : `*/${n}`} * * ${dows}`;
  }
  if (n !== 1 || times.length === 0) return null;
  const minutes = new Set(times.map((t) => t[1]));
  if (minutes.size !== 1) return null;
  const minute = [...minutes][0];
  const hours = times.map((t) => t[0]).join(",");
  const start = rule.start ? { m: Number(rule.start.slice(5, 7)), d: Number(rule.start.slice(8, 10)) } : null;
  switch (rule.freq) {
    case "daily":
      // A rule intersects the two filters. A five-field cron would run on either.
      if (rule.byMonthDay && rule.byWeekday) return null;
      return `${minute} ${hours} ${rule.byMonthDay ? rule.byMonthDay.join(",") : "*"} * ${dows}`;
    case "weekly":
      return `${minute} ${hours} * * ${rule.byWeekday ? dows : start ? String(fromDayNumber(parseDate(rule.start as string)).weekday) : "*"}`;
    case "monthly":
      if (rule.byWeekday) return null;
      return `${minute} ${hours} ${(rule.byMonthDay ?? (start ? [start.d] : [1])).join(",")} * *`;
    case "yearly":
      if (rule.byWeekday) return null;
      return `${minute} ${hours} ${(rule.byMonthDay ?? (start ? [start.d] : [1])).join(",")} ${(rule.byMonth ?? (start ? [start.m] : [1])).join(",")} *`;
  }
}

/** A simple cron (minute hour day month weekday, numbers/lists/steps) as a rule; null when it doesn't map. */
export function cronToRule(cron: string, timezone: string): ScheduleRule | null {
  let spec: ReturnType<typeof parseCron>;
  try {
    spec = parseCron(cron);
  } catch {
    return null;
  }
  const [mi, h, dom, mon, dow] = cron.trim().split(/\s+/) as [string, string, string, string, string];
  if (!/^\d+$/.test(mi) || (spec.dayRestricted && spec.weekdayRestricted)) return null;
  if (dow !== "*" && !/^[\d,-]+$/.test(dow)) return null;
  const byWeekday = spec.weekdayRestricted ? WEEKDAYS.filter((_, i) => spec.weekdays.has(i)) : undefined;
  const minute = String(Number(mi)).padStart(2, "0");
  const step = /^\*\/(\d+)$/.exec(h);
  if (h === "*" || step) {
    // A cron restarts the step at midnight. An hourly rule keeps counting from the start.
    const interval = step ? Number(step[1]) : 1;
    if (dom !== "*" || mon !== "*" || 24 % interval !== 0) return null;
    return { freq: "hourly", interval, times: [`00:${minute}`], timezone, byWeekday };
  }
  const list = /^\d+(,\d+)*$/;
  if (!list.test(h)) return null;
  const times = [...spec.hours].map((x) => `${String(x).padStart(2, "0")}:${minute}`);
  if (mon !== "*" || dom !== "*") {
    if (!list.test(dom)) return null;
    const byMonthDay = [...spec.days];
    if (mon === "*") return { freq: "monthly", byMonthDay, times, timezone };
    if (!list.test(mon)) return null;
    return { freq: "yearly", byMonth: [...spec.months], byMonthDay, times, timezone };
  }
  return byWeekday ? { freq: "weekly", byWeekday, times, timezone } : { freq: "daily", times, timezone };
}

const EN_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const EN_DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const enOrdinal = (n: number) =>
  n === -1
    ? "last"
    : n === -2
      ? "second to last"
      : `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;
const enList = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * A rule in words, in English: "Every 2 weeks, Mon and Wed, at 09:00 (Brasília time), until 12/31".
 * For the model and as a fallback; the app writes its own sentence from the rule.
 */
export function describeRule(rule: ScheduleRule): string {
  const n = rule.interval ?? 1;
  const plain = (rule.byWeekday ?? []).every((w) => w.length === 2);
  const weekdays = (rule.byWeekday ?? []).filter((w) => w.length === 2);
  const isWorkdays = plain && weekdays.length === 5 && WORKDAYS.every((w) => weekdays.includes(w));
  const dayList = () => enList(weekdays.map((w) => EN_DAYS[WEEKDAYS.indexOf(w as Weekday)] as string));
  const every = (unit: string) => (n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`);
  const monthPart = () => {
    if (rule.byWeekday && !plain) {
      return rule.byWeekday
        .map((w) => {
          const [, pos, code] = DAY_SPEC.exec(w) as unknown as [string, string, Weekday];
          return `on the ${enOrdinal(Number(pos))} ${EN_DAYS_LONG[WEEKDAYS.indexOf(code)]}`;
        })
        .join(" and ");
    }
    if (isWorkdays && rule.bySetPos !== undefined) {
      return setPos(rule)
        .map((p) => `on the ${enOrdinal(p)} business day`)
        .join(" and ");
    }
    if (weekdays.length && rule.bySetPos !== undefined) {
      const names = enList(weekdays.map((w) => EN_DAYS_LONG[WEEKDAYS.indexOf(w as Weekday)] as string));
      return setPos(rule)
        .map((p) => `on the ${enOrdinal(p)} ${names}`)
        .join(" and ");
    }
    if (rule.byMonthDay) {
      return `on the ${enList(rule.byMonthDay.map((d) => (d === -1 ? "last day" : d < 0 ? `${enOrdinal(d)} day` : enOrdinal(d))))}`;
    }
    return rule.start ? `on the ${enOrdinal(Number(rule.start.slice(8, 10)))}` : "";
  };
  const parts: string[] = [];
  switch (rule.freq) {
    case "hourly":
      parts.push(every("hour"));
      if (weekdays.length) parts.push(isWorkdays ? "on weekdays" : dayList());
      break;
    case "daily":
      if (isWorkdays && n === 1) parts.push("Weekdays");
      else {
        parts.push(every("day"));
        if (weekdays.length) parts.push(dayList());
      }
      break;
    case "weekly":
      parts.push(every("week"));
      if (isWorkdays) parts.push("on weekdays");
      else if (weekdays.length) parts.push(dayList());
      else if (rule.start) parts.push(EN_DAYS[fromDayNumber(parseDate(rule.start)).weekday] as string);
      break;
    case "monthly":
      parts.push(every("month"));
      parts.push(monthPart());
      break;
    case "yearly": {
      parts.push(every("year"));
      const months = rule.byMonth ?? (rule.start ? [Number(rule.start.slice(5, 7))] : []);
      parts.push(
        `${monthPart()}${months.length ? ` of ${enList(months.map((m) => EN_MONTHS[m - 1] as string))}` : ""}`,
      );
      break;
    }
  }
  const times = rule.times ?? (rule.time ? [rule.time] : []);
  if (rule.freq === "hourly") {
    const minute = times[0]?.slice(3) ?? "00";
    if (minute !== "00") parts.push(`at minute ${minute}`);
  } else if (times.length) parts.push(`at ${enList(times)}`);
  let text = `${parts.filter(Boolean).join(", ")} (${timezoneName(rule.timezone)})`;
  if (rule.until) {
    const [y, m, d] = rule.until.split("-");
    text += `, until ${m}/${d}${y === String(new Date().getUTCFullYear()) ? "" : `/${y}`}`;
  }
  if (rule.count) text += `, ${rule.count} ${rule.count === 1 ? "time" : "times"}`;
  return text;
}
