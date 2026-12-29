import { type Database, rowsOf, schema, sql } from "@dougbot/db";
import { groupBy } from "./groups";

const { portalCards, portalLists, portalPosts } = schema;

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

/**
 * Why an agent's card day is refused, in words it can act on (the `portal_card` and `portal_plan` tools), or null.
 * `produce_on` is a day that exists; a `post_on`/`date` written as a day (`YYYY-MM-DD…`) must exist too, while words
 * ("semana que vem") pass.
 */
export function cardDayRefusal(field: string, value: string | null | undefined, kind: "day" | "date"): string | null {
  if (!value) return null;
  if (kind === "day") {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && realDay(value)
      ? null
      : `\`${field}\` is a day that exists, YYYY-MM-DD: "${value}" isn't one. Send it again with a real day.`;
  }
  return /^\d{4}-\d{2}-\d{2}/.test(value) && !realDay(value)
    ? `\`${field}\` "${value}" isn't a day that exists. Send it again with a real day, YYYY-MM-DDTHH:MM (for example 2027-02-28T10:00).`
    : null;
}

/** How many lists one pass looks at. */
const BACKFILL_BATCH = 200;

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;

/**
 * The week a list's posts cover (their days, `YYYY-MM-DD`, any order, repeats counted): the span from the first to the
 * last when it fits in seven days; past that, the seven-day window that holds the most of them (the earliest on a
 * tie), from its first post to its last. Null with no day.
 */
export function weekOfDays(days: string[]): { from: string; to: string } | null {
  const counts = new Map<string, number>();
  for (const day of days) counts.set(day, (counts.get(day) ?? 0) + 1);
  // Only the distinct start days matter. As the start advances, the last included day never retreats.
  const sorted = [...counts.keys()].sort();
  let end = 0,
    count = 0,
    best = 0,
    week = null;
  for (const from of sorted) {
    const start = dayNumber(from);
    while (end < sorted.length && dayNumber(sorted[end] as string) - start <= 6)
      count += counts.get(sorted[end++] as string) ?? 0;
    if (count > best) {
      best = count;
      week = { from, to: sorted[end - 1] as string };
    }
    count -= counts.get(from) ?? 0;
  }
  return week;
}

/**
 * Schedule lists made before a list held its own week (docs/adr/doug-0057-redesign-vidro-celular.md, addenda of
 * 2026-11-22) take it once, from the days of all their posts, sent to the client or not (a sent one's day is the one
 * the client has, as the board reads it: the portal's scheduled day, else the card's own), through `weekOfDays`. It
 * runs after boot on the workers' tick, never in the boot path (a card's date is tenant data), and marks every list it
 * looks at (`week_backfilled`), so each is read once: a week a person cleared, or a list made without one, stays so.
 * Dates that aren't real days (`realDay`) are skipped. Returns how many lists it looked at.
 */
export async function backfillListWeeks(db: Database): Promise<number> {
  const rows = rowsOf<{ id: string; day: string | null }>(
    await db.execute(sql`
    with pending as (
      select id, org_id, client, kind, starts_on from ${portalLists}
      where week_backfilled is null order by id limit ${BACKFILL_BATCH}
    )
    select l.id, coalesce(to_char(p.scheduled_for at time zone 'UTC', 'YYYY-MM-DD'), c.date) as day
    from pending l left join ${portalCards} c on l.kind='plan' and l.starts_on is null
      and c.list=l.id and c.org_id=l.org_id and c.client=l.client
    left join ${portalPosts} p on p.org_id=l.org_id and p.client=l.client and p.id::text=c.item`),
  );
  if (!rows.length) return 0;
  const weeks = Array.from(
    groupBy(rows, (r) => r.id),
    ([id, cards]) => {
      const week = weekOfDays(cards.flatMap((c) => realDay(c.day) ?? []));
      return { id, first: week?.from, last: week?.to };
    },
  );
  // An explicit choice, including clearing a week, marks the list and wins over this snapshot.
  await db.execute(sql`
    update ${portalLists} l set week_backfilled=true,
      starts_on=case when l.kind='plan' and l.starts_on is null then w.first else l.starts_on end,
      ends_on=case when l.kind='plan' and l.starts_on is null and w.first is not null then w.last else l.ends_on end
    from jsonb_to_recordset(${JSON.stringify(weeks)}::jsonb) as w(id uuid, first text, last text)
    where l.id=w.id and l.week_backfilled is null`);
  return weeks.length;
}
