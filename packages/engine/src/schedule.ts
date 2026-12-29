import { utcMillis } from "@dougbot/ui/calendar-days";
import { isValidCron, nextCronTime, zonedParts, zonedTime } from "./cron";
import type { ErrorParams } from "./errors";
import {
  cronToRule,
  describeRule,
  nextOccurrence,
  normalizeRule,
  ruleToCron,
  type ScheduleRule,
  timezoneName,
  type Weekday,
} from "./rrule";
import { type RecurrenceReading, type ScheduleReader, splitLocalDateTime } from "./schedule-reader";

/**
 * Schedules and moments people write ("toda segunda às 9h", "amanhã às 9h",
 * in any language) become rules and instants here. The words are read by a
 * `ScheduleReader` (a model with structured output); this code only checks
 * what it answered, converts local times to UTC and refuses the past or
 * rules that never fire. A cron expression is accepted as it is (syntax).
 */
export type ScheduleParse =
  | {
      ok: true;
      /** Empty when only the rule can say it ("every 2 weeks"). */
      cron: string;
      description: string;
      timezone: string;
      /** The structured form; null for a cron that doesn't map to one. */
      rule: ScheduleRule | null;
    }
  /** `code` is stable (the app translates it); `error` is the English fallback. */
  | { ok: false; error: string; code: string; params?: ErrorParams };

/**
 * A phrase that may also be a single moment ("hoje às 17h", "sexta 14h"), for the one-off task's box in Rotinas
 * (docs/adr/doug-0153-one-off-scheduled-tasks.md): `once` with its instant, else what `parseSchedule` answers.
 */
export type ScheduleOrOnceParse =
  | ScheduleParse
  | { ok: true; once: true; at: string; description: string; timezone: string };

/** A schedule phrase read: a rule, a cron rules can't hold, or a one-off moment. */
export type ScheduleReading =
  | { ok: true; type: "rule"; rule: ScheduleRule; cron: string | null; description: string; next: Date }
  | { ok: true; type: "cron"; cron: string; description: string; next: Date }
  | { ok: true; type: "once"; at: Date; description: string }
  | { ok: false; error: string; code: string; params?: ErrorParams };

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const hhmm = ([h, m]: [number, number]) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

// The English text is what agents read: a workspace with no model of its own to read words can still take cron.
const UNREADABLE = {
  ok: false as const,
  error:
    'Couldn\'t read the schedule in words. Send it as a 5-field cron expression in the workspace\'s time zone instead: "0 9 * * 1-5" is weekdays at 9am, "0 1 * * *" every day at 1am.',
  code: "schedule.unreadable",
};

/** A 5-field cron expression as typed (syntax, not language); null when it isn't one. */
function asCron(text: string) {
  const cron = text.trim().replace(/\s+/g, " ");
  return cron.split(" ").length === 5 && isValidCron(cron) ? cron : null;
}

const ONE_OFF_OR_COMPLEX =
  /\b(hoje|amanha|ontem|proxima|proximo|tomorrow|today|next|this|quinzen|every\s+(?:other|[2-9]\d*)\s+(?:week|day|month|year|hour)|a\s+cada\s+[2-9]\d*\s+(?:seman|di|mes|ano|hor)|ultimo|ultima|primeiro|primeira|last|first|business\s+day|dia\s+\d+|month|mes|ano|year|fevereiro|february|janeiro|january|marco|march|abril|april|maio|may|junho|june|julho|july|agosto|august|setembro|september|outubro|october|novembro|november|dezembro|december)\b/;

const WEEKDAY_TOKENS: readonly [RegExp, Weekday][] = [
  [/\b(?:domingos?|sundays?|sun)\b/, "SU"],
  [/\b(?:segundas?(?:-feiras?)?|mondays?|mon)\b/, "MO"],
  [/\b(?:tercas?(?:-feiras?)?|tuesdays?|tue|tues)\b/, "TU"],
  [/\b(?:quartas?(?:-feiras?)?|wednesdays?|wed)\b/, "WE"],
  [/\b(?:quintas?(?:-feiras?)?|thursdays?|thu|thur|thurs)\b/, "TH"],
  [/\b(?:sextas?(?:-feiras?)?|fridays?|fri)\b/, "FR"],
  [/\b(?:sabados?|saturdays?|sat)\b/, "SA"],
];

const WEEKDAYS_MON_FRI: Weekday[] = ["MO", "TU", "WE", "TH", "FR"];

const stripAccents = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Reads a single unambiguous local time of day ("9h", "9h30", "09:30", "6:30pm", "9am"); null when missing or invalid. */
function extractTime(norm: string): string | null {
  const ampm = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/.exec(norm);
  if (ampm) {
    const rawH = Number(ampm[1]);
    const m = Number(ampm[2] ?? "0");
    if (rawH < 1 || rawH > 12 || m > 59) return null;
    const h = (rawH % 12) + (ampm[3] === "pm" ? 12 : 0);
    return hhmm([h, m]);
  }
  const hm = /\b(\d{1,2})\s*(?:h\s*(\d{2})?|:\s*(\d{2})|\s+horas?(?:\s+e\s+(\d{1,2}))?)\b/.exec(norm);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2] ?? hm[3] ?? hm[4] ?? "0");
    if (h > 23 || m > 59) return null;
    return hhmm([h, m]);
  }
  return null;
}

/**
 * Deterministic fallback for common recurring schedule phrases in Portuguese and English when no LLM
 * `ScheduleReader` is configured or when the reader fails. Keeps `SCHEDULE_INPUT`'s own examples
 * ("dias úteis às 9h", "toda segunda às 9h", "every hour") working without a model round-trip; returns
 * null for one-offs, complex rules or ambiguous wording so callers keep their normal refusal.
 */
function commonRecurrence(phrase: string, timezone: string): RecurrenceReading | null {
  const norm = stripAccents(phrase);
  if (!norm || ONE_OFF_OR_COMPLEX.test(norm)) return null;

  const everyMin = /^(?:a\s+cada|every)\s+(\d{1,2})\s*(?:minutos?|minutes?|mins?)$/.exec(norm);
  if (everyMin) {
    const every = Number(everyMin[1]);
    return every >= 1 && every <= 59 ? { type: "minutes", every } : null;
  }

  if (/^(?:toda\s+(?:a\s+)?hora|de\s+hora\s+em\s+hora|a\s+cada\s+hora|every\s+hour|hourly)$/.test(norm)) {
    return { type: "rule", rule: { freq: "hourly", times: ["00:00"], timezone } };
  }

  const time = extractTime(norm);
  if (!time) return null;

  if (
    /\b(?:dias?\s+uteis|dia\s+util|weekdays?|segunda\s+a\s+sexta|mon(?:day)?\s*(?:-|to|through)\s*fri(?:day)?)\b/.test(
      norm,
    )
  ) {
    return { type: "rule", rule: { freq: "weekly", byWeekday: WEEKDAYS_MON_FRI, times: [time], timezone } };
  }

  if (/\b(?:todo\s+(?:o\s+)?dia|todos?\s+os\s+dias|diariamente|every\s+day|daily)\b/.test(norm)) {
    return { type: "rule", rule: { freq: "daily", times: [time], timezone } };
  }

  const days = WEEKDAY_TOKENS.filter(([re]) => re.test(norm)).map(([, code]) => code);
  if (days.length > 0 && /\b(?:tod[ao]s?|every|cada|semanal(?:mente)?|weekly)\b/.test(norm)) {
    return { type: "rule", rule: { freq: "weekly", byWeekday: days, times: [time], timezone } };
  }

  return null;
}

const failure = (error: unknown) => ({
  ok: false as const,
  error: error instanceof Error ? error.message : String(error),
  code: (error as { code?: string }).code ?? "schedule.invalid",
  ...((error as { params?: ErrorParams }).params ? { params: (error as { params?: ErrorParams }).params } : {}),
});

/** A rule checked (`normalizeRule`) and known to fire after `now`. */
function ruleReading(input: ScheduleRule, now: Date): ScheduleReading {
  let rule: ScheduleRule;
  try {
    rule = normalizeRule(input, now);
  } catch (error) {
    return failure(error);
  }
  const next = nextOccurrence(rule, now);
  if (!next) return { ok: false, error: "This schedule never happens (or the series ended)", code: "schedule.never" };
  return { ok: true, type: "rule", rule, cron: ruleToCron(rule), description: describeRule(rule), next };
}

function checkMoment(at: Date | null, now: Date) {
  if (!at || !Number.isFinite(at.getTime()))
    return { ok: false as const, error: "That time doesn't exist in this time zone.", code: "when.nonexistent" };
  if (at.getTime() <= now.getTime())
    return { ok: false as const, error: "That time has already passed.", code: "when.past" };
  return { ok: true as const, at };
}

/** The instant of a local "YYYY-MM-DDTHH:mm" in `timezone`, refused when invalid, skipped by DST or past. */
function momentReading(
  local: string,
  timezone: string,
  now: Date,
  withinMinute = 0,
): { ok: true; at: Date } | { ok: false; error: string; code: string } {
  const parts = splitLocalDateTime(local);
  if (!parts) {
    return {
      ok: false,
      error: 'Couldn\'t tell when. Try something like "tomorrow at 9am", "Friday at 3pm" or "in 2 hours".',
      code: "when.unreadable",
    };
  }
  const at = zonedTime(parts.year, parts.month, parts.day, parts.hour, parts.minute, timezone);
  if (at) at.setTime(at.getTime() + withinMinute);
  return checkMoment(at, now);
}

/**
 * A schedule phrase in `timezone`: a cron expression as it is, else what the
 * reader answers (a rule, or a one-off moment), checked here.
 */
export async function readSchedule(
  reader: ScheduleReader | null | undefined,
  input: { orgId: string; phrase: string; timezone: string; now?: Date },
): Promise<ScheduleReading> {
  const now = input.now ?? new Date();
  const phrase = input.phrase.trim();
  if (!phrase) return { ok: false, error: "Say when the routine should run", code: "routine.schedule_required" };
  const cron = asCron(phrase);
  if (cron) {
    const asRule = cronToRule(cron, input.timezone);
    if (asRule) return ruleReading(asRule, now);
    const next = nextCronTime(cron, input.timezone, now);
    if (!next) return { ok: false, error: "This schedule never happens", code: "schedule.never" };
    return { ok: true, type: "cron", cron, description: `cron ${cron} (${timezoneName(input.timezone)})`, next };
  }
  const reading =
    (reader
      ? await reader
          .readRecurrence({ orgId: input.orgId, phrase: phrase.slice(0, 300), timezone: input.timezone, now })
          .catch(() => null)
      : null) ?? commonRecurrence(phrase, input.timezone);
  if (!reading) return UNREADABLE;
  if (reading.type === "minutes") {
    const every = `*/${reading.every} * * * *`;
    const next = nextCronTime(every, input.timezone, now);
    if (!next) return { ok: false, error: "This schedule never happens", code: "schedule.never" };
    const description = reading.every === 1 ? "Every minute" : `Every ${reading.every} minutes`;
    return { ok: true, type: "cron", cron: every, description, next };
  }
  if (reading.type === "once") {
    const moment = momentReading(reading.localDateTime, input.timezone, now);
    if (!moment.ok) return moment;
    return { ok: true, type: "once", at: moment.at, description: describeWhen(moment.at, input.timezone, now) };
  }
  return ruleReading({ ...reading.rule, timezone: input.timezone }, now);
}

/** A recurring schedule as cron (when cron can say it) and rule; a one-off is refused. */
export async function parseSchedule(
  reader: ScheduleReader | null | undefined,
  input: { orgId: string; phrase: string; timezone: string; now?: Date },
): Promise<ScheduleParse> {
  const answer = await parseScheduleOrOnce(reader, input);
  return "once" in answer
    ? {
        ok: false,
        error: 'That is a single moment, not a schedule that repeats. Try "every Monday at 9am".',
        code: "schedule.not_recurring",
      }
    : answer;
}

/** `parseSchedule`, where a single moment is an answer too (`once`) instead of `schedule.not_recurring`. */
export async function parseScheduleOrOnce(
  reader: ScheduleReader | null | undefined,
  input: { orgId: string; phrase: string; timezone: string; now?: Date },
): Promise<ScheduleOrOnceParse> {
  const reading = await readSchedule(reader, input);
  if (!reading.ok) return reading;
  if (reading.type === "once") {
    return {
      ok: true,
      once: true,
      at: reading.at.toISOString(),
      description: reading.description,
      timezone: input.timezone,
    };
  }
  return {
    ok: true,
    cron: reading.cron ?? "",
    description: reading.description,
    timezone: input.timezone,
    rule: reading.type === "rule" ? reading.rule : null,
  };
}

// ── One-off times ("amanhã às 9h") for reminders ─────────────────────────────

/** `code` is stable (the app or the model can say it in the person's language); `error` is English. */
export type WhenParse =
  | { ok: true; at: Date; timezone: string; description: string }
  | { ok: false; error: string; code: string };

const addDays = (y: number, mo: number, d: number, n: number) => {
  const t = new Date(utcMillis(y, mo - 1, d + n));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
};
const weekdayOf = (y: number, mo: number, d: number) => new Date(utcMillis(y, mo - 1, d)).getUTCDay();

/** "tomorrow, Oct 16, at 09:00 (Brasília time)"; other days by weekday ("Monday, Oct 19, …"). */
export function describeWhen(at: Date, timezone: string, now = new Date()) {
  const p = zonedParts(at, timezone);
  const today = zonedParts(now, timezone);
  const tomorrow = addDays(today.year, today.month, today.day, 1);
  const same = (a: { year: number; month: number; day: number }) =>
    a.year === p.year && a.month === p.month && a.day === p.day;
  const day = same(today)
    ? "today"
    : same(tomorrow)
      ? "tomorrow"
      : (WEEKDAY_NAMES[weekdayOf(p.year, p.month, p.day)] ?? "");
  const date = `${MONTH_NAMES[p.month - 1]} ${p.day}${p.year !== today.year ? `, ${p.year}` : ""}`;
  return `${day}, ${date}, at ${hhmm([p.hour, p.minute])} (${timezoneName(timezone)})`;
}

const ISO = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * A plain duration from now, whole ("daqui a 5 minutos", "in 2 hours", "dentro de 1 hora"): exact arithmetic that needs
 * no model and still works while none answers. Days are left to the reader: a day has a time of day to keep.
 */
const FROM_NOW =
  /^(?:daqui (?:a|à)|em|en|in|dentro de|within|after)\s+(\d{1,4}|um|uma|un|una|an?|one)\s*(min(?:uto|ute)?s?|h|hrs?|horas?|hours?)(?:\s+from now)?\.?$/i;

function fromNow(text: string, now: Date): Date | null {
  const m = FROM_NOW.exec(text);
  if (!m) return null;
  const count = /^\d/.test(m[1] ?? "") ? Number(m[1]) : 1;
  if (count < 1) return null;
  return new Date(now.getTime() + count * (/^h/i.test(m[2] ?? "") ? 3_600_000 : 60_000));
}

/**
 * A one-off time in `timezone`: ISO 8601 as it is (with an offset or Z:
 * exact; without: local wall time), else what the reader answers ("amanhã às
 * 9h", "in 2 hours", "vendredi à 15h"). Needs a time of day; the past is refused.
 */
export async function parseWhen(
  reader: ScheduleReader | null | undefined,
  input: { orgId: string; text: string; timezone: string; now?: Date },
): Promise<WhenParse> {
  const now = input.now ?? new Date();
  const raw = input.text.trim();
  if (!raw) return { ok: false, error: "Say when.", code: "when.required" };
  const done = (moment: ReturnType<typeof momentReading>): WhenParse =>
    moment.ok
      ? { ok: true, at: moment.at, timezone: input.timezone, description: describeWhen(moment.at, input.timezone, now) }
      : moment;
  const iso = ISO.exec(raw);
  if (iso) {
    const [, date, time, seconds = "0", fraction = "", offset] = iso;
    const local = `${date}T${time}`;
    // Date silently rolls February 30 into March. Check the written fields even with an explicit offset.
    if (Number(seconds) > 59 || (offset && !splitLocalDateTime(local))) return done(checkMoment(null, now));
    if (offset) return done(checkMoment(new Date(raw.replace(" ", "T")), now));
    return done(
      momentReading(local, input.timezone, now, Number(seconds) * 1000 + Number(fraction.slice(0, 3).padEnd(3, "0"))),
    );
  }
  const relative = fromNow(raw, now);
  if (relative) return done(checkMoment(relative, now));
  const reading = reader
    ? await reader
        .readMoment({ orgId: input.orgId, text: raw.slice(0, 300), timezone: input.timezone, now })
        .catch(() => ({ error: "unreadable" as const }))
    : ({ error: "unreadable" } as const);
  if ("error" in reading) {
    return reading.error === "time_missing"
      ? { ok: false, error: 'The time of day is missing (for example, "at 9am").', code: "when.time_missing" }
      : {
          ok: false,
          error: 'Couldn\'t tell when. Try something like "tomorrow at 9am", "Friday at 3pm" or "in 2 hours".',
          code: "when.unreadable",
        };
  }
  return done(reading.at ? checkMoment(reading.at, now) : momentReading(reading.localDateTime, input.timezone, now));
}
