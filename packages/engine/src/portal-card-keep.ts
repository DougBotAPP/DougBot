import type { ApprovalPortal, PortalCard, PortalItem, PortalList, PortalWeek, PubSub } from "@dougbot/adapters";
import { and, type Database, eq, gt, ne, schema, sql } from "@dougbot/db";
import { type IssueActor, updateIssue } from "./issues";

/*
 * A card stays on its client's schedule whatever happens to its post (docs/adr/doug-0065-cards-stay.md): to do, in
 * production, with the client, approved or posted. Each card's task keeps where the card stands (`KeptPlace`, on
 * `source.synced.card`), and a card that is gone from the portal with nobody here deleting it (a person's delete
 * cancels its task) is made again from its task, in the same list and place, tied to its post and to the same task.
 */

const { issues } = schema;

/** Where a card stands and what it carries besides what the task already holds (title, description, day, lead). */
export interface KeptPlace {
  list?: string | null;
  order?: number;
  /** The post's own date on the card. */
  date?: string | null;
  labels?: string[];
  members?: string[];
  files?: { id: string; name: string }[];
}

export const keptPlaceOf = (card: PortalCard): KeptPlace => ({
  list: card.list,
  order: card.order,
  date: card.date,
  labels: card.labels,
  members: card.members,
  files: card.files,
});

/** Tasks made at most this long ago are watched: older ones are history the portal may have tidied away. */
const RESTORE_WITHIN_MS = 45 * 86_400_000;
/** At most this many cards made again in one pass: the rest come at the next one, seconds later. */
const RESTORE_PER_PASS = 40;

interface KeptSource {
  type: "portal";
  client?: string;
  cardId?: string;
  shelved?: boolean;
  synced?: { card?: { stage?: string; kind?: string; item?: string; lead?: string | null } & KeptPlace };
  [key: string]: unknown;
}

type KindOf = PortalCard["type"];
const KINDS: readonly KindOf[] = ["reel", "carousel", "image", "story"];

const dayOf = (value: string | null | undefined) =>
  value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * A week read from a list's name when the portal keeps none ("SEMANA 23/11 ate 27/11", "Semana 16 a 20/11"), in the
 * year of `near`, the day being placed. Null when the name says no range.
 */
export function weekOfName(name: string, near: string): PortalWeek | null {
  const m = /(\d{1,2})(?:\/(\d{1,2}))?\s*(?:a|até|ate|-|–|—)\s*(\d{1,2})\/(\d{1,2})/i.exec(name);
  if (!m) return null;
  const year = Number(near.slice(0, 4));
  const toMonth = Number(m[4]);
  const fromMonth = m[2] ? Number(m[2]) : toMonth;
  const fromYear = fromMonth > toMonth ? year - 1 : year;
  const from = `${fromYear}-${pad(fromMonth)}-${pad(Number(m[1]))}`;
  const to = `${year}-${pad(toMonth)}-${pad(Number(m[3]))}`;
  return from <= to ? { from, to } : null;
}

/** The schedule list a card goes back to: the one it was in, else the week its day falls in, else none. */
export function listFor(
  kept: KeptPlace | undefined,
  day: string | null,
  lists: Pick<PortalList, "id" | "name" | "kind" | "week">[],
): string | null {
  const plan = lists.filter((l) => l.kind === "plan");
  if (kept?.list && plan.some((l) => l.id === kept.list)) return kept.list;
  if (!day) return null;
  const found = plan.find((l) => {
    const week = l.week ?? weekOfName(l.name, day);
    return week ? day >= week.from && day <= week.to : false;
  });
  return found?.id ?? null;
}

const plain = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

export interface KeepDeps {
  db: Database;
  pubsub?: PubSub;
  log?: { warn: (message: string, details?: Record<string, unknown>) => void };
  /** Who the pass writes tasks as. */
  writer: IssueActor;
}

/** Bounded-concurrency runner for portal recovery API calls. */
async function runBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await fn(items[idx] as T);
    }
  });
  await Promise.all(workers);
}

/**
 * Puts back every watched card that is gone: its task is not canceled (a person who deletes a card cancels it), its card
 * id is no longer at the portal, and its client still has cards there (a portal that answered with none is not
 * believed). A card the pass already gave its post meanwhile is that card: it takes the task and the old place, and the
 * task the pass made for it is canceled. `allCards` gets the cards made again.
 */
export async function restoreVanishedCards(
  deps: KeepDeps,
  portal: ApprovalPortal,
  orgId: string,
  allCards: PortalCard[],
  allItems: PortalItem[],
): Promise<number> {
  const { db } = deps;
  const present = new Set(allCards.map((c) => c.id));
  const clientsWithCards = new Set(allCards.map((c) => c.client).filter(Boolean));
  if (clientsWithCards.size === 0) return 0;
  const clientList = [...clientsWithCards];
  const presentList = [...present];
  const rows = await db
    .select({
      id: issues.id,
      title: issues.title,
      description: issues.description,
      dueDate: issues.dueDate,
      source: issues.source,
      createdAt: issues.createdAt,
    })
    .from(issues)
    .where(
      and(
        eq(issues.orgId, orgId),
        sql`${issues.source}->>'type' = 'portal'`,
        ne(issues.status, "canceled"),
        gt(issues.createdAt, new Date(Date.now() - RESTORE_WITHIN_MS)),
        sql`coalesce(${issues.source}->>'shelved', 'false') <> 'true'`,
        sql`${issues.source}->>'cardId' is not null and ${issues.source}->>'cardId' <> ''`,
        sql`${issues.source}->>'client' in (${sql.join(
          clientList.map((c) => sql`${c}`),
          sql`, `,
        )})`,
        presentList.length > 0
          ? sql`${issues.source}->>'cardId' not in (${sql.join(
              presentList.map((id) => sql`${id}`),
              sql`, `,
            )})`
          : undefined,
      ),
    )
    .limit(RESTORE_PER_PASS);
  if (rows.length === 0) return 0;

  const cardByTask = new Map<string, PortalCard>();
  const cardByClientItem = new Map<string, PortalCard>();
  for (const c of allCards) {
    if (c.task && !cardByTask.has(c.task)) cardByTask.set(c.task, c);
    if (c.item && !cardByClientItem.has(`${c.client}\0${c.item}`)) cardByClientItem.set(`${c.client}\0${c.item}`, c);
  }
  const itemsByClient = new Map<string, PortalItem[]>();
  for (const item of allItems) {
    const bucket = itemsByClient.get(item.client);
    if (bucket) bucket.push(item);
    else itemsByClient.set(item.client, [item]);
  }

  const points: { id: string; source: KeptSource }[] = [];
  interface WorkItem {
    row: (typeof rows)[number];
    source: KeptSource;
    client: string;
    kept: NonNullable<KeptSource["synced"]>["card"] | undefined;
    item: PortalItem | undefined;
    standing: PortalCard | undefined;
  }
  const standingWork: WorkItem[] = [];
  const createWork: WorkItem[] = [];
  const clientsNeedingLists = new Set<string>();

  for (const row of rows) {
    const source = row.source as KeptSource;
    const client = source.client;
    if (!client || !source.cardId || source.shelved || present.has(source.cardId)) continue;
    if (!clientsWithCards.has(client)) continue;
    // Made again already (a pass that stopped before pointing the task at it): the task follows it.
    const own = cardByTask.get(row.id);
    if (own) {
      points.push({ id: row.id, source: { ...source, cardId: own.id } });
      continue;
    }
    const kept = source.synced?.card;
    const posts = itemsByClient.get(client) ?? [];
    let item = kept?.item ? posts.find((i) => i.id === kept.item) : undefined;
    if (!item && !kept?.item) {
      // Gone as it was sent, before any pass saw its post: the one post of that title from around the task's time.
      const since = row.createdAt.getTime() - RESTORE_WITHIN_MS;
      const same = posts.filter(
        (i) => plain(i.title) === plain(row.title) && (!i.createdAt || (Date.parse(i.createdAt) || 0) >= since),
      );
      if (same.length === 1) item = same[0];
    }
    const standing = item ? cardByClientItem.get(`${client}\0${item.id}`) : undefined;
    clientsNeedingLists.add(client);
    const work: WorkItem = { row, source, client, kept, item, standing };
    if (standing) standingWork.push(work);
    else createWork.push(work);
  }

  const lists = new Map<string, PortalList[]>();
  const listErrors = new Map<string, unknown>();
  await Promise.all(
    [...clientsNeedingLists].map(async (client) => {
      try {
        lists.set(client, await portal.lists(client));
      } catch (error) {
        listErrors.set(client, error);
      }
    }),
  );

  let restored = 0;

  for (const { row, source, client, kept, standing, item } of standingWork) {
    if (restored >= RESTORE_PER_PASS) break;
    try {
      if (listErrors.has(client)) throw listErrors.get(client);
      const day = dayOf(kept?.date) ?? dayOf(item?.scheduledFor) ?? dayOf(row.dueDate);
      const list = listFor(kept, day, lists.get(client) ?? []);
      const target = standing as PortalCard;
      // The pass gave the post a card of its own: that card is this one, put where this one was.
      if (target.task && target.task !== row.id) {
        const [twin] = await db.select().from(issues).where(eq(issues.id, target.task));
        const twinSource = twin?.source as KeptSource | undefined;
        if (twin && twinSource?.cardId === target.id) {
          if (twin.status !== "canceled") {
            await updateIssue({ db, pubsub: deps.pubsub }, deps.writer, orgId, twin.id, { status: "canceled" });
          }
          await db
            .update(issues)
            .set({ source: { ...twinSource, cardId: `merged:${target.id}`, mergedInto: row.id } })
            .where(eq(issues.id, twin.id));
        }
      }
      const updated = await portal.updateCard(
        target.id,
        {
          task: row.id,
          ...(target.list ? {} : list ? { list, ...(kept?.order !== undefined ? { order: kept.order } : {}) } : {}),
          ...(target.description ? {} : { description: row.description }),
          ...(target.members.length || !kept?.members?.length ? {} : { members: kept.members }),
          ...(target.labels.length || !kept?.labels?.length ? {} : { labels: kept.labels }),
          ...(target.produceOn || !row.dueDate ? {} : { produceOn: row.dueDate }),
        },
        "sync",
      );
      const at = allCards.findIndex((c) => c.id === target.id);
      if (at >= 0) allCards[at] = updated;
      points.push({ id: row.id, source: { ...source, cardId: target.id } });
      restored++;
    } catch (error) {
      deps.log?.warn("approval portal: a vanished card could not be put back", {
        task: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const remaining = Math.max(0, RESTORE_PER_PASS - restored);
  await runBounded(createWork.slice(0, remaining), 5, async ({ row, source, client, kept, item }) => {
    try {
      if (listErrors.has(client)) throw listErrors.get(client);
      const day = dayOf(kept?.date) ?? dayOf(item?.scheduledFor) ?? dayOf(row.dueDate);
      const list = listFor(kept, day, lists.get(client) ?? []);
      const kind = KINDS.includes(kept?.kind as KindOf) ? (kept?.kind as KindOf) : "image";
      const members = kept?.members ?? (kept?.lead ? [kept.lead] : []);
      const made = await portal.createCard(
        client,
        {
          title: row.title.slice(0, 120),
          type: kind,
          description: row.description,
          produceOn: row.dueDate,
          date: kept?.date ?? null,
          list,
          ...(list && kept?.list === list && kept.order !== undefined ? { order: kept.order } : {}),
          labels: kept?.labels ?? [],
          members,
          files: kept?.files ?? [],
          ...(item ? { item: item.id } : {}),
          task: row.id,
          ...(!item && (kept?.stage === "posted" || kept?.stage === "scheduled") ? { done: true } : {}),
        },
        "sync",
      );
      allCards.push(made);
      present.add(made.id);
      points.push({ id: row.id, source: { ...source, cardId: made.id } });
      restored++;
    } catch (error) {
      deps.log?.warn("approval portal: a vanished card could not be put back", {
        task: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  if (points.length > 0) {
    await db.execute(sql`update ${issues} as i set source = v.source::jsonb
      from (values ${sql.join(
        points.map((p) => sql`(${p.id}::uuid, ${JSON.stringify(p.source)})`),
        sql`, `,
      )}) as v(id, source)
      where i.id = v.id`);
  }
  return restored;
}
