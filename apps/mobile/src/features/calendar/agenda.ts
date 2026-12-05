import { addDays, type CalItem, type DayEntry, dayEntries, sameDay } from "@dougbot/client/lib/calendar";

/**
 * Agenda on the phone (the redesign's Ferramentas tile and its "Agenda de hoje" widget, docs/adr/doug-0057-redesign-vidro-celular.md):
 * the workspace's own calendar (`GET …/calendar`, the web's), today and the days after it as one list. Pure, so it is
 * unit-tested.
 */

/** How many days it reads, today first. The tile, the widget and the screen read the same range: one request. */
export const AGENDA_DAYS = 14;

/** The days it covers, from today's midnight. */
export const agendaDays = (today: Date, n = AGENDA_DAYS): Date[] =>
  Array.from({ length: n }, (_, i) => addDays(today, i));

/** Each day that has something, its rows in order (all day first, then by time); the empty days are left out. */
export function agendaGroups(items: CalItem[], days: readonly Date[]): { day: Date; list: DayEntry[] }[] {
  return days.map((day) => ({ day, list: dayEntries(items, day) })).filter((g) => g.list.length > 0);
}

/** Today at a glance: how many things it has, and the next one still to come (else its first). */
export function todayGlance(items: CalItem[], today: Date, now: Date): { count: number; next: DayEntry | null } {
  const list = dayEntries(items, today);
  const next = list.find((e) => !e.item.allDay && e.at >= now) ?? list[0] ?? null;
  return { count: list.length, next };
}

/** A day's name in the list: "Hoje", "Amanhã", else its short date ("sex, 28 nov"). */
export function dayName(day: Date, today: Date, words: { today: string; tomorrow: string }, short: string): string {
  if (sameDay(day, today)) return words.today;
  if (sameDay(day, addDays(today, 1))) return words.tomorrow;
  return short;
}

/** Whose a routine's row is, to say it: who set it up, when that isn't the person reading. */
export const routineMaker = (item: Pick<CalItem, "kind" | "setBy">, meId: string | null): string | null =>
  item.kind === "routine" && item.setBy && meId && item.setBy !== meId ? item.setBy : null;
