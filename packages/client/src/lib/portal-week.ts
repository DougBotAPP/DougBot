import type { PlanCard } from "../api/types";
import { portalDayOf } from "./portal";

/*
 * A card carried to another week of the schedule (docs/adr/doug-0057-redesign-vidro-celular.md, item 9, and its
 * addendum of 2026-11-22): the lists are weeks, so the card goes out on the same weekday of that week, at the same time.
 * One rule for the web and the phone: both compute the date here and save it with the move (`PortalMove.date`).
 */

/** A `YYYY-MM-DD` as a count of days, and back: the arithmetic of a move by whole weeks, free of time zones. */
const dayCount = (ymd: string) =>
  Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10))) / 86_400_000;
const dayOfCount = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);

/** The first and last post day of a list's cards (`YYYY-MM-DD`); null without any. */
function spanOf(cards: readonly Pick<PlanCard, "postOn">[]): { from: number; to: number } | null {
  const days = cards
    .flatMap((c) => (c.postOn ? [portalDayOf(c.postOn) ?? ""] : []))
    .filter(Boolean)
    .sort();
  const from = days[0];
  const to = days[days.length - 1];
  return from && to ? { from: dayCount(from), to: dayCount(to) } : null;
}

/**
 * The date a card takes when carried to `list` (the list's cards; the card itself, if among them, doesn't count). The
 * same weekday and time in that list's week ("5 dez → 12 dez"); a card with no date yet takes that week's first working
 * day, Monday. Null when it keeps its date: the list holds no dated post or spans more than a week, the card is already
 * in that week, its date isn't a day (written in words), or it isn't the team's to move any more (sent to the portal,
 * which the client approves or schedules there; finished; a material).
 */
export function weekMoveOf(
  card: Pick<PlanCard, "id" | "item" | "done" | "material"> & { date?: string | null },
  list: readonly Pick<PlanCard, "id" | "postOn">[],
): string | null {
  if (card.material || card.done || card.item) return null;
  const span = spanOf(list.filter((c) => c.id !== card.id));
  if (!span || span.to - span.from > 6) return null;
  if (!card.date) {
    // That week's Monday: the week of the list's middle day (getUTCDay: Sunday 0).
    const mid = Math.round((span.from + span.to) / 2);
    const weekday = new Date(mid * 86_400_000).getUTCDay();
    return dayOfCount(mid - ((weekday + 6) % 7));
  }
  const day = portalDayOf(card.date);
  if (!day) return null;
  const weeks = Math.round(((span.from + span.to) / 2 - dayCount(day)) / 7);
  if (weeks === 0) return null;
  // Only the day changes: its time, and whatever else the portal wrote after it, stay as they were.
  return `${dayOfCount(dayCount(day) + weeks * 7)}${card.date.slice(10)}`;
}
