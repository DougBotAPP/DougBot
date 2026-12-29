/**
 * "Antes de você prometer": a deadline being typed in the composer ("entrego até sexta", "te mando amanhã às 15h",
 * "I'll send it by Friday at 3pm"), found on the device and checked against the person's own commitments by the
 * server (`POST …/promise-check`, `packages/engine/src/promise-check.ts`). When that moment is already full, the
 * composer offers one quieter moment in a discreet line, and a tap rewrites only the deadline's words, in the
 * language they were typed in. Nothing goes anywhere until the person sends.
 *
 * Only a promise counts: a deadline with a promising verb in the same draft ("entrego", "te mando", "I'll send"). A
 * date alone ("a reunião é sexta") is no promise and is left alone.
 */

import type { TFunction } from "i18next";
import type { PromiseVerdict } from "../send-checks/api";
import { capitalize, dateFormat, relativeDay, toYmd as ymd } from "./format";

export type PromiseLang = "pt" | "en";

export interface FoundPromise {
  /** Where the deadline's words are in the draft (the part a tap rewrites). */
  start: number;
  end: number;
  /** The promised day, `YYYY-MM-DD` on the device's calendar. */
  day: string;
  /** The promised hour, `HH:MM`, when one was said. */
  time?: string;
  lang: PromiseLang;
  /** How it was said, kept when rewritten: "até", "by", "às"… */
  prep: string;
  /** `time`: only an hour was said ("até as 15h"); `date`: a numbered day ("dia 20", "20/12"). */
  shape: "day" | "date" | "time";
}

const L = "\\p{L}";
const START = `(?<![${L}\\d])`;
const END = `(?![${L}])`;

const PT_CUE =
  /(?<![\p{L}])(entreg(o|amos|a)|envi(o|amos)|mand(o|amos)|te passo|passo (pra|para)|fica(m)? pront[oa]s?|ficar(á|a|ão|ao) pront[oa]s?|estar(á|a|ão|ao) pront[oa]s?|consigo|prometo|termin(o|amos)|finaliz(o|amos)|vou (entregar|mandar|enviar|terminar|finalizar)|posso (entregar|mandar|enviar)|garanto)(?![\p{L}])/iu;
const EN_CUE =
  /\b(i'?ll|i will|we'?ll|we will|will (be ready|be done|send|deliver|have|finish)|can (deliver|send|have it)|i promise|deliver|send (it|you|over|them)|have (it|them) (ready|done))\b/i;

const PT_WEEKDAYS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const EN_WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const PT_DAY = new RegExp(
  `${START}(?:(até|ate)\\s+(?:a\\s+|o\\s+)?)?(hoje|amanh[ãa]|depois de amanh[ãa]|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado|domingo)(?:-feira)?${END}`,
  "iu",
);
const PT_DATE = new RegExp(
  `${START}(?:(até|ate)\\s+(?:o\\s+)?)?(?:dia\\s+(\\d{1,2})(?:\\/(\\d{1,2}))?|(\\d{1,2})\\/(\\d{1,2}))(?![\\d/])`,
  "iu",
);
const PT_TIME = new RegExp(
  `${START}((?:até|ate)\\s+(?:as|às)\\s+|(?:as|às)\\s+)(\\d{1,2})(?:h(\\d{2})?|:(\\d{2}))${END}`,
  "iu",
);
const PT_TIME_AFTER = /^(\s*,?\s*(?:(?:até|ate)\s+)?(?:as|às)?\s*)(\d{1,2})(?:h(\d{2})?|:(\d{2}))(?![\p{L}\d])/iu;

const EN_DAY =
  /\b(?:(by|on|until|till|before)\s+)?(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
const EN_DATE = /\b(?:(by|on|until|till|before)\s+)?the\s+(\d{1,2})(?:st|nd|rd|th)\b/i;
const EN_TIME = /\b((?:by|at|before|until)\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i;
const EN_TIME_AFTER = /^(\s*,?\s*(?:at|by|before)?\s*)(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i;

const pad = (n: number) => String(n).padStart(2, "0");
const at = (base: Date, days: number) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
const hhmm = (h: number, m: number) => (h >= 0 && h < 24 && m >= 0 && m < 60 ? `${pad(h)}:${pad(m)}` : null);
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

function weekdayFrom(now: Date, weekday: number) {
  return at(now, (weekday - now.getDay() + 7) % 7);
}

function dateFrom(now: Date, day: number, month?: number): Date | null {
  if (day < 1 || day > 31 || (month !== undefined && (month < 1 || month > 12))) return null;
  // Choose the month and year first. Date silently rolls a missing February day into March.
  const current = now.getMonth();
  const target = month === undefined ? current + Number(day < now.getDate()) : month - 1;
  const passed = target < current || (target === current && day < now.getDate());
  const date = new Date(now.getFullYear() + Number(passed), target, day);
  return date.getDate() === day ? date : null;
}

function enHour(h: number, ampm: string) {
  const pm = ampm.toLowerCase() === "pm";
  if (h < 1 || h > 12) return -1;
  return (h % 12) + (pm ? 12 : 0);
}

interface DayHit {
  index: number;
  length: number;
  date: Date;
  prep: string;
  shape: "day" | "date";
}

function ptDay(text: string, now: Date): DayHit | null {
  const day = PT_DAY.exec(text);
  const date = PT_DATE.exec(text);
  const hits: DayHit[] = [];
  if (day) {
    const word = plain(day[2] as string);
    const offset = word === "hoje" ? 0 : word === "amanha" ? 1 : word === "depois de amanha" ? 2 : null;
    const d =
      offset !== null ? at(now, offset) : weekdayFrom(now, PT_WEEKDAYS.map(plain).indexOf(word.replace(/-feira$/, "")));
    hits.push({ index: day.index, length: day[0].length, date: d, prep: day[1] ?? "", shape: "day" });
  }
  if (date) {
    const n = Number(date[2] ?? date[4]);
    const month = date[3] ?? date[5];
    const d = dateFrom(now, n, month === undefined ? undefined : Number(month));
    if (d) hits.push({ index: date.index, length: date[0].length, date: d, prep: date[1] ?? "", shape: "date" });
  }
  return hits.sort((a, b) => a.index - b.index)[0] ?? null;
}

function enDay(text: string, now: Date): DayHit | null {
  const day = EN_DAY.exec(text);
  const date = EN_DATE.exec(text);
  const hits: DayHit[] = [];
  if (day) {
    const word = (day[2] as string).toLowerCase();
    const d =
      word === "today" ? at(now, 0) : word === "tomorrow" ? at(now, 1) : weekdayFrom(now, EN_WEEKDAYS.indexOf(word));
    hits.push({ index: day.index, length: day[0].length, date: d, prep: day[1] ?? "", shape: "day" });
  }
  if (date) {
    const d = dateFrom(now, Number(date[2]));
    if (d) hits.push({ index: date.index, length: date[0].length, date: d, prep: date[1] ?? "", shape: "date" });
  }
  return hits.sort((a, b) => a.index - b.index)[0] ?? null;
}

/** The deadline promised in a draft, or null: no promising verb, no deadline, or a moment already past. */
export function findPromise(text: string, now: Date = new Date()): FoundPromise | null {
  if (text.trim().length < 6) return null;
  const lang: PromiseLang | null = PT_CUE.test(text) ? "pt" : EN_CUE.test(text) ? "en" : null;
  if (!lang) return null;
  const today = ymd(now);
  const nowTime = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const hit = lang === "pt" ? ptDay(text, now) : enDay(text, now);
  let found: FoundPromise | null = null;
  if (hit) {
    const after = text.slice(hit.index + hit.length);
    const tm = (lang === "pt" ? PT_TIME_AFTER : EN_TIME_AFTER).exec(after);
    let time: string | undefined;
    let length = hit.length;
    if (tm) {
      const h = lang === "pt" ? Number(tm[2]) : enHour(Number(tm[2]), tm[4] as string);
      const m = Number((lang === "pt" ? (tm[3] ?? tm[4]) : tm[3]) ?? 0);
      const t = hhmm(h, m);
      // A bare number after the day ("sexta 20") is no hour unless it reads as one ("15h", "3pm", "às 15:00").
      if (t) {
        time = t;
        length += tm[0].length;
      }
    }
    found = { start: hit.index, end: hit.index + length, day: ymd(hit.date), lang, prep: hit.prep, shape: hit.shape };
    if (time) found.time = time;
  } else {
    const tm = (lang === "pt" ? PT_TIME : EN_TIME).exec(text);
    if (tm) {
      const h = lang === "pt" ? Number(tm[2]) : enHour(Number(tm[2]), tm[4] as string);
      const m = Number((lang === "pt" ? (tm[3] ?? tm[4]) : tm[3]) ?? 0);
      const t = hhmm(h, m);
      if (t)
        found = {
          start: tm.index,
          end: tm.index + tm[0].length,
          day: today,
          time: t,
          lang,
          prep: tm[1] ?? "",
          shape: "time",
        };
    }
  }
  if (!found || found.day < today) return null;
  if (found.day === today && found.time && found.time <= nowTime) return null;
  return found;
}

function timeWords(lang: PromiseLang, time: string) {
  const [h, m] = time.split(":").map(Number) as [number, number];
  if (lang === "pt") return `${h}h${m ? pad(m) : ""}`;
  return `${h % 12 === 0 ? 12 : h % 12}${m ? `:${pad(m)}` : ""}${h < 12 ? "am" : "pm"}`;
}

function dayWords(lang: PromiseLang, day: string, now: Date, shape: FoundPromise["shape"]) {
  const diff = daysBetween(ymd(now), day);
  const date = new Date(`${day}T12:00:00`);
  if (lang === "pt") {
    if (diff === 0) return "hoje";
    if (diff === 1) return "amanhã";
    if (shape === "date") return `dia ${date.getDate()}/${pad(date.getMonth() + 1)}`;
    if (diff < 7) return PT_WEEKDAYS[date.getDay()] as string;
    return `dia ${date.getDate()}`;
  }
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff < 7 && shape !== "date") {
    const w = EN_WEEKDAYS[date.getDay()] as string;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }
  const n = date.getDate();
  const suffix =
    n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th";
  return `the ${n}${suffix}`;
}

/** The deadline's words for another moment, said the way the person said the first one. */
export function promisePhrase(
  found: FoundPromise,
  alt: { day: string; time?: string },
  now: Date = new Date(),
): string {
  const { lang } = found;
  const sameDay = alt.day === ymd(now);
  const time = alt.time ? timeWords(lang, alt.time) : "";
  if (found.shape === "time" && alt.time) {
    const lead = found.prep || (lang === "pt" ? "às " : "by ");
    const hour = `${lead}${time}`;
    return sameDay ? hour : `${dayWords(lang, alt.day, now, "day")} ${hour}`;
  }
  const prep = found.prep ? `${found.prep} ` : "";
  const day = dayWords(lang, alt.day, now, found.shape);
  const joint = lang === "pt" ? " às " : " at ";
  return `${prep}${day}${time ? `${joint}${time}` : ""}`;
}

/** The draft with its deadline's words put right. */
export function rewritePromise(
  text: string,
  found: FoundPromise,
  alt: { day: string; time?: string },
  now = new Date(),
) {
  const phrase = promisePhrase(found, alt, now);
  const kept = text.slice(found.start, found.end);
  // Keep the first letter's case: a sentence that started with the deadline still starts with a capital.
  const cased = /^\p{Lu}/u.test(kept) ? phrase.charAt(0).toUpperCase() + phrase.slice(1) : phrase;
  return `${text.slice(0, found.start)}${cased}${text.slice(found.end)}`;
}

/** The device's time zone, for the server to read meetings on the same calendar. */
export function deviceTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Compare calendar days, including across daylight saving changes. */
export function promiseDayName(day: string, locale: string, now = new Date()) {
  const diff = daysBetween(ymd(now), day);
  const said =
    diff === 0 || diff === 1
      ? relativeDay(locale, diff)
      : dateFormat(locale, diff < 7 ? { weekday: "long" } : { weekday: "long", day: "numeric" }).format(
          new Date(`${day}T12:00:00`),
        );
  return capitalize(said, locale);
}

export function promiseConflict(t: TFunction, locale: string, conflict: NonNullable<PromiseVerdict["conflict"]>) {
  if (conflict.kind === "busy_day")
    return t("promiseCheck.busy", {
      day: promiseDayName(conflict.day, locale),
      count: conflict.tasks + conflict.cards + conflict.meetings,
    });
  return conflict.title
    ? t("promiseCheck.meeting", { title: conflict.title, until: conflict.until })
    : t("promiseCheck.meetingPrivate", { until: conflict.until });
}
