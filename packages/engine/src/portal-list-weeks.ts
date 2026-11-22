import { and, type Database, eq, inArray, isNull, schema } from "@dougbot/db";

const { portalCards, portalLists } = schema;

/**
 * A calendar day written `YYYY-MM-DD` (alone or with its time after it) that exists: "2027-02-28" is one,
 * "2027-02-30" and "2027-13-01" are not. Card dates are free text, from people and from the agents' tool, so nothing
 * reads one as a day before this says it is.
 */
export function realDay(value: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(value ?? "");
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d
    ? `${m[1]}-${m[2]}-${m[3]}`
    : null;
}

/** How many lists one pass looks at. */
const BACKFILL_BATCH = 200;

/**
 * Schedule lists made before a list held its own week (docs/adr/doug-0057-redesign-vidro-celular.md, addenda of
 * 2026-11-22) take it once, from their own cards not sent to the client, when those fall within a week. It runs after
 * boot on the workers' tick, never in the boot path (a card's date is tenant data), and marks every list it looks at
 * (`week_backfilled`), so each is read once: a week a person cleared, or a list made without one, stays so. Dates that
 * aren't real days (`realDay`) are skipped. Returns how many lists it looked at.
 */
export async function backfillListWeeks(db: Database): Promise<number> {
  const lists = await db
    .select({ id: portalLists.id, kind: portalLists.kind, startsOn: portalLists.startsOn })
    .from(portalLists)
    .where(isNull(portalLists.weekBackfilled))
    .limit(BACKFILL_BATCH);
  if (lists.length === 0) return 0;
  const ids = lists.map((l) => l.id);
  const cards = await db
    .select({ list: portalCards.list, date: portalCards.date, item: portalCards.item })
    .from(portalCards)
    .where(inArray(portalCards.list, ids));
  for (const list of lists) {
    let week: { from: string; to: string } | null = null;
    if (list.kind === "plan" && !list.startsOn) {
      const days = cards
        .filter((c) => c.list === list.id && !c.item)
        .flatMap((c) => realDay(c.date) ?? [])
        .sort();
      const from = days[0];
      const to = days[days.length - 1];
      if (from && to && (Date.parse(to) - Date.parse(from)) / 86_400_000 <= 6) week = { from, to };
    }
    await db
      .update(portalLists)
      .set({ weekBackfilled: true, ...(week ? { startsOn: week.from, endsOn: week.to } : {}) })
      .where(and(eq(portalLists.id, list.id), isNull(portalLists.weekBackfilled)));
  }
  return lists.length;
}
