import type { MeetingCalendarProvider, UpcomingMeetingItem } from "@dougbot/client";

/**
 * Words and formats shared by the Meetings hub's tabs (docs/adr/doug-0127-meetings-hub.md). The page is written in
 * Portuguese like the meeting bot's other screens (doug-0126).
 */

export const PROVIDER_NAMES: Record<MeetingCalendarProvider, string> = {
  internal: "Calendário DougBot",
  google_calendar: "Google Calendar",
  microsoft_teams: "Microsoft Teams",
};

export const PLATFORM_NAMES: Record<"google_meet" | "microsoft_teams", string> = {
  google_meet: "Google Meet",
  microsoft_teams: "Microsoft Teams",
};

export const AUTO_JOIN_MODE_NAMES = {
  manual: "Só quando eu pedir",
  ask_before: "Perguntar antes",
  auto_external: "Reuniões com convidados externos",
  auto_all: "Todas as reuniões com link",
} as const;

/** Why the bot will (or won't) join, in a few words. */
export const AUTO_JOIN_REASONS: Record<string, string> = {
  no_link: "Sem link de Meet ou Teams",
  override_always: "Você escolheu: sempre",
  override_never: "Você escolheu: nunca",
  private: "Evento privado",
  one_on_one: "Conversa 1:1",
  manual: "Entra só quando você pedir",
  ask_before: "Pergunta antes de entrar",
  auto_all: "Entra em todas",
  external: "Tem convidados externos",
  internal_only: "Só pessoas do time",
};

/** The minutes' templates (phase 2 of doug-0127). */
export const TEMPLATE_NAMES = {
  executive: "Executivo",
  sales: "Vendas",
  daily: "Daily",
  one_on_one: "1:1",
} as const;

export const ACTIVE_STATES = new Set(["requested", "joining", "in_lobby", "gating", "live", "paused", "leaving"]);

export const SESSION_STATUS_NAMES: Record<string, string> = {
  requested: "Pedido",
  joining: "Entrando",
  in_lobby: "Na sala de espera",
  gating: "Avisando no chat",
  live: "Transcrevendo",
  paused: "Pausado",
  leaving: "Saindo",
  ended: "Encerrada",
  interrupted: "Interrompida",
  failed: "Falhou",
};

export function dayLabel(iso: string, locale: string, now = new Date()): string {
  const d = new Date(iso);
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(d) - startOf(now)) / 86_400_000);
  if (diff === 0) return "Hoje";
  if (diff === 1) return "Amanhã";
  return new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" }).format(d);
}

export function timeRange(startIso: string, endIso: string, locale: string): string {
  const f = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
  return `${f.format(new Date(startIso))} – ${f.format(new Date(endIso))}`;
}

export function dateTime(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

export function minutesLabel(seconds: number): string {
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function msStamp(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/** Meetings grouped by their local day, in order. */
export function byDay(meetings: UpcomingMeetingItem[]): { day: string; items: UpcomingMeetingItem[] }[] {
  const groups = new Map<string, UpcomingMeetingItem[]>();
  for (const m of meetings) {
    const d = new Date(m.startAt);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }
  return [...groups.values()].map((items) => ({ day: items[0]!.startAt, items }));
}

/** A `datetime-local` value (local time) for an instant. */
export function localInputValue(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The next whole half hour, at least 15 minutes from now. */
export function nextSlot(now = new Date()): Date {
  const d = new Date(now.getTime() + 15 * 60_000);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60);
  return d;
}

/** Emails typed with commas, semicolons, spaces or lines between them. */
export function splitEmails(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((e) => e.trim())
    .filter(Boolean);
}

/** A line of a meeting to open in Transcrições & Atas (a citation, a decision, a next step): phase 3 of doug-0127. */
export interface MeetingFocus {
  sessionId: string;
  /** The transcript line to show; null opens the meeting at its start. */
  seq: number | null;
  excerpt: string;
  speakerName: string | null;
}
