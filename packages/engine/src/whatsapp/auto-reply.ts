import { schema, sql } from "@dougbot/db";

type WhatsAppAutoReplyConfig = schema.WhatsAppAutoReplyConfig;

/** What a number answers by rule: the choice alone, in code, with no database and no model. */

/** Messages of a conversation no rule wrote: a rule's answer is no one having read it. */
export const notByRule = sql`not coalesce(${schema.whatsappMessages.raw} ? '_autoRule', false)`;

/** An ignored message does not become an unanswered request when someone restores the conversation. */
const chats = schema.whatsappChats;
export const activeWhatsAppChat = sql`not ${chats.ignored} and (${chats.restoredAt} is null or ${chats.lastAt} > ${chats.restoredAt})`;

const TEXT_MAX = 4000;
const KEYWORDS_MAX = 100;
const COOLDOWN_MAX_MIN = 7 * 24 * 60;

export const AUTO_REPLY_DEFAULTS: WhatsAppAutoReplyConfig = {
  enabled: false,
  aiFallback: true,
  timezone: "America/Sao_Paulo",
  cooldownMin: 240,
  humanize: true,
  alwaysTranscribe: false,
  welcome: { enabled: false, text: "Olá, {nome}! Recebemos sua mensagem e já vamos te atender." },
  away: {
    enabled: false,
    start: "09:00",
    end: "18:00",
    days: [1, 2, 3, 4, 5],
    text: "Olá, {nome}! Estamos fora do horário de atendimento. Respondemos assim que voltarmos.",
  },
  keywords: [],
};

const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
const words = (value: unknown, fallback: string) =>
  typeof value === "string" ? value.trim().slice(0, TEXT_MAX) : fallback;

const TIME_RE = /^(\d{1,2}):(\d{2})$/;
const ZONE_FMT_MAX = 128;
const ZONE_FMT_CACHE = new Map<string, Intl.DateTimeFormat | null>();
const WEEKDAY_IDX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const COMBINING = /\p{M}/gu;
const NON_WORD = /[^\p{L}\p{N}]+/gu;
const ASCII_NON_WORD = /[^a-z0-9]+/g;
const SPLIT_KW_RE = /[,;\n]/;
const KW_CACHE_MAX = 2048;
const KW_CACHE = new Map<string, string[]>();

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) return true;
  }
  return false;
}

function minutesOf(time: unknown): number | null {
  const match = typeof time === "string" ? TIME_RE.exec(time.trim()) : null;
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
}

function clock(time: unknown, fallback: string): string {
  const at = minutesOf(time);
  if (at === null) return fallback;
  return `${String(Math.floor(at / 60)).padStart(2, "0")}:${String(at % 60).padStart(2, "0")}`;
}

function formatterForZone(zone: string): Intl.DateTimeFormat | null {
  if (zone.length === 0 || zone.length > 100) return null;
  const hit = ZONE_FMT_CACHE.get(zone);
  if (hit !== undefined) return hit;
  let fmt: Intl.DateTimeFormat | null = null;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    fmt = null;
  }
  if (ZONE_FMT_CACHE.size >= ZONE_FMT_MAX) {
    const oldest = ZONE_FMT_CACHE.keys().next().value;
    if (oldest !== undefined) ZONE_FMT_CACHE.delete(oldest);
  }
  ZONE_FMT_CACHE.set(zone, fmt);
  return fmt;
}

function validZone(zone: unknown): zone is string {
  return typeof zone === "string" && formatterForZone(zone) !== null;
}

/** A stored or sent configuration made whole: what is missing or makes no sense is the default's. */
export function normalizeAutoReplyConfig(input?: Partial<WhatsAppAutoReplyConfig> | null): WhatsAppAutoReplyConfig {
  const d = AUTO_REPLY_DEFAULTS;
  const given = input ?? {};
  const cooldown = given.cooldownMin;
  const days = Array.isArray(given.away?.days) ? given.away.days : d.away.days;
  const seen = new Set<string>();
  const keywords = (Array.isArray(given.keywords) ? given.keywords : []).slice(0, KEYWORDS_MAX).map((rule, i) => {
    let id = typeof rule?.id === "string" && rule.id ? rule.id : `k${i + 1}`;
    while (seen.has(id)) id = `${id}-${i + 1}`;
    seen.add(id);
    return { id, words: words(rule?.words, ""), reply: words(rule?.reply, ""), enabled: flag(rule?.enabled, true) };
  });
  return {
    enabled: flag(given.enabled, d.enabled),
    aiFallback: flag(given.aiFallback, d.aiFallback),
    timezone: validZone(given.timezone) ? given.timezone : d.timezone,
    cooldownMin:
      typeof cooldown === "number" && Number.isFinite(cooldown)
        ? Math.min(COOLDOWN_MAX_MIN, Math.max(0, Math.round(cooldown)))
        : d.cooldownMin,
    humanize: flag(given.humanize, d.humanize),
    alwaysTranscribe: flag(given.alwaysTranscribe, d.alwaysTranscribe),
    welcome: {
      enabled: flag(given.welcome?.enabled, d.welcome.enabled),
      text: words(given.welcome?.text, d.welcome.text),
    },
    away: {
      enabled: flag(given.away?.enabled, d.away.enabled),
      start: clock(given.away?.start, d.away.start),
      end: clock(given.away?.end, d.away.end),
      days: [...new Set(days)].filter((day) => Number.isInteger(day) && day >= 0 && day <= 6).sort((a, b) => a - b),
      text: words(given.away?.text, d.away.text),
    },
    keywords,
  };
}

function localNow(now: Date, zone: string): { day: number; minute: number } {
  const fmt = formatterForZone(zone) ?? formatterForZone(AUTO_REPLY_DEFAULTS.timezone);
  if (!fmt) return { day: -1, minute: 0 };
  const parts = fmt.formatToParts(now);
  let day = -1;
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "weekday") day = WEEKDAY_IDX[p.value] ?? -1;
    else if (p.type === "hour") hour = Number(p.value);
    else if (p.type === "minute") minute = Number(p.value);
  }
  return { day, minute: hour * 60 + minute };
}

/**
 * `start` to `end` on `days` are the hours the number is open, the end itself already closed. An end before the start
 * runs past midnight and belongs to the day it started; an end equal to it is the whole day. No day: never open.
 */
export function isOutsideBusinessHours(
  away: WhatsAppAutoReplyConfig["away"],
  timezone: string = AUTO_REPLY_DEFAULTS.timezone,
  now: Date = new Date(),
): boolean {
  const { day, minute } = localNow(now, validZone(timezone) ? timezone : AUTO_REPLY_DEFAULTS.timezone);
  const start = minutesOf(away.start) ?? 9 * 60;
  const end = minutesOf(away.end) ?? 18 * 60;
  const today = day >= 0 && away.days.includes(day);
  if (start === end) return !today;
  if (start < end) return !(today && minute >= start && minute < end);
  const yesterday = day >= 0 && away.days.includes((day + 6) % 7);
  return !((today && minute >= start) || (yesterday && minute < end));
}

/** Words to compare: no case, no accents, one space between them and around. */
function spoken(text: string): string {
  if (!hasNonAscii(text)) {
    const bare = text.toLowerCase().replace(ASCII_NON_WORD, " ").trim();
    return ` ${bare} `;
  }
  const bare = text.normalize("NFD").replace(COMBINING, "").toLowerCase().replace(NON_WORD, " ").trim();
  return ` ${bare} `;
}

function compiledWords(raw: string): string[] {
  const trimmed = raw.trim().slice(0, TEXT_MAX);
  const hit = KW_CACHE.get(trimmed);
  if (hit) return hit;
  const out: string[] = [];
  for (const part of trimmed.split(SPLIT_KW_RE)) {
    const s = spoken(part);
    if (s.length > 2) out.push(s);
  }
  if (KW_CACHE.size >= KW_CACHE_MAX) {
    const oldest = KW_CACHE.keys().next().value;
    if (oldest !== undefined) KW_CACHE.delete(oldest);
  }
  KW_CACHE.set(trimmed, out);
  return out;
}

/** `{nome}` and `{cliente}` filled in, each standing in for the other; with neither, they leave no gap behind. */
export function interpolateQuickReply(body: string, vars: { nome?: string; cliente?: string }): string {
  const nome = vars.nome?.trim() || vars.cliente?.trim() || "";
  const cliente = vars.cliente?.trim() || vars.nome?.trim() || "";
  return body.replace(/(,? ?)\{(nome|cliente)\}/gi, (_all, before: string, name: string) => {
    const value = name.toLowerCase() === "nome" ? nome : cliente;
    return value ? before + value : "";
  });
}

/**
 * The rule that answers a message: a keyword in it, else the away message out of hours (once per cooldown), else the
 * welcome of a contact's first message. Null: no rule answers.
 */
export function pickAutoReplyRule(input: {
  config: WhatsAppAutoReplyConfig | null | undefined;
  text: string;
  contactName?: string;
  isNew?: boolean;
  /** When this conversation last got the away message, in milliseconds. */
  lastAwayAt?: number | null;
  now?: Date;
}): { kind: "keyword" | "away" | "welcome"; text: string } | null {
  const given = input.config;
  if (!given?.enabled) return null;
  const d = AUTO_REPLY_DEFAULTS;
  const now = input.now ?? new Date();
  const answer = (kind: "keyword" | "away" | "welcome", text: string) => ({
    kind,
    text: interpolateQuickReply(text, { nome: input.contactName }),
  });

  const said = spoken(input.text);
  const rawKeywords = Array.isArray(given.keywords) ? given.keywords : [];
  const maxKw = Math.min(rawKeywords.length, KEYWORDS_MAX);
  for (let i = 0; i < maxKw; i++) {
    const rule = rawKeywords[i];
    if (!rule || rule.enabled === false) continue;
    const reply = words(rule.reply, "");
    if (!reply) continue;
    const needles = compiledWords(typeof rule.words === "string" ? rule.words : "");
    for (const needle of needles) {
      if (said.includes(needle)) return answer("keyword", reply);
    }
  }

  const cooldown = given.cooldownMin;
  const cooldownMin =
    typeof cooldown === "number" && Number.isFinite(cooldown)
      ? Math.min(COOLDOWN_MAX_MIN, Math.max(0, Math.round(cooldown)))
      : d.cooldownMin;
  const rested = input.lastAwayAt == null || now.getTime() - input.lastAwayAt >= cooldownMin * 60_000;
  const awayEnabled = flag(given.away?.enabled, d.away.enabled);
  const awayText = words(given.away?.text, d.away.text);
  if (awayEnabled && awayText && rested) {
    const away = {
      enabled: awayEnabled,
      start: typeof given.away?.start === "string" ? given.away.start : d.away.start,
      end: typeof given.away?.end === "string" ? given.away.end : d.away.end,
      days: Array.isArray(given.away?.days) ? given.away.days : d.away.days,
      text: awayText,
    };
    if (isOutsideBusinessHours(away, validZone(given.timezone) ? given.timezone : d.timezone, now)) {
      return answer("away", awayText);
    }
  }
  const welcomeEnabled = flag(given.welcome?.enabled, d.welcome.enabled);
  const welcomeText = words(given.welcome?.text, d.welcome.text);
  if (welcomeEnabled && welcomeText && input.isNew) return answer("welcome", welcomeText);
  return null;
}
