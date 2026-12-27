import { and, asc, type Database, desc, type Executor, eq, gte, lte, schema, sql } from "@dougbot/db";
import {
  ANSWER_CARDS_MAX,
  ANSWER_SOURCES_MAX,
  type AnswerCard,
  type AnswerSource,
  answerRefs,
  siteOf,
} from "@dougbot/ui/answer/cards";
import { requireChannelAccess } from "./channels";
import { PLACE_KEPT_MS } from "./message-place";

const { agentRunSteps, messages } = schema;

/**
 * Rich answers (docs/adr/doug-0054-rich-answers.md): the search tools number what they find (`w1` a page, `p1` a place,
 * `i1` a picture) and keep it on their result step (`data.cards`); a reply names them in lines of their own
 * (`::card[p1]`, `::map[p1,p2]`, `::images[i1,i2]`), and the cards it names ride on it as `meta.cards`, with the sites
 * it drew on as `meta.sources`. While it is written, the same cards go with its words (`agent.draft`).
 */

/** The last number given per run and letter, in this process. Read from the run's steps on first use. */
const counters = new Map<string, { n: number; at: number }>();
const COUNTER_TTL_MS = 6 * 60 * 60_000;
const COUNTER_MAX = 10_000;

/** The run's cards in its steps, oldest first: a later search's card wins an id given twice. */
async function stepCards(db: Executor, orgId: string, runId: string): Promise<AnswerCard[]> {
  const rows = await db
    .select({ cards: sql<unknown>`${agentRunSteps.data}->'data'->'cards'` })
    .from(agentRunSteps)
    .where(
      and(
        eq(agentRunSteps.orgId, orgId),
        eq(agentRunSteps.runId, runId),
        eq(agentRunSteps.kind, "tool_result"),
        sql`jsonb_typeof(${agentRunSteps.data}->'data'->'cards') = 'array'`,
      ),
    )
    .orderBy(asc(agentRunSteps.seq));
  return rows.flatMap((r) => (Array.isArray(r.cards) ? (r.cards as AnswerCard[]).filter(isCard) : []));
}

const isCard = (c: unknown): c is AnswerCard =>
  Boolean(c) && typeof (c as AnswerCard).id === "string" && typeof (c as AnswerCard).title === "string";

/**
 * `count` new ids with `letter` for this run: `w4`, `w5`… after the ones it was given. The first time a process numbers
 * for a run (a run that went on after a restart), it reads the highest number its steps hold.
 */
export async function nextAnswerIds(
  db: Executor,
  where: { orgId: string; runId: string },
  letter: "w" | "p" | "i",
  count: number,
): Promise<string[]> {
  const key = `${where.runId}:${letter}`;
  const now = Date.now();
  // Entries are refreshed in insertion order, so the oldest entry is always first.
  for (const [k, v] of counters) {
    if (now - v.at <= COUNTER_TTL_MS && counters.size <= COUNTER_MAX) break;
    counters.delete(k);
  }
  let held = counters.get(key);
  let at = now;
  if (!held) {
    const taken = where.runId ? await stepCards(db, where.orgId, where.runId).catch(() => []) : [];
    const top = taken
      .map((c) => (c.id.startsWith(letter) ? Number(c.id.slice(1)) : 0))
      .reduce((a, b) => Math.max(a, Number.isFinite(b) ? b : 0), 0);
    at = Date.now();
    held = counters.get(key) ?? { n: top, at };
  }
  const ids = Array.from({ length: count }, (_, i) => `${letter}${held.n + i + 1}`);
  counters.delete(key);
  counters.set(key, { n: held.n + count, at });
  if (counters.size > COUNTER_MAX) {
    for (const k of counters.keys()) {
      if (counters.size <= COUNTER_MAX) break;
      counters.delete(k);
    }
  }
  return ids;
}

/** Every card the run's searches found so far, by id. */
export async function runAnswerCards(db: Executor, orgId: string, runId: string): Promise<Map<string, AnswerCard>> {
  const out = new Map<string, AnswerCard>();
  for (const c of await stepCards(db, orgId, runId)) out.set(c.id, c);
  return out;
}

const stripSlashes = (s: string) => {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* / */) end--;
  return end === s.length ? s : s.slice(0, end);
};

// Punctuation trimmed from the end of a bare URL: . , ; : ! ? ' "
const TRAILING_PUNCT = new Set([46, 44, 59, 58, 33, 63, 39, 34]);

/** Markdown links in a text (`[words](https://…)`) and bare addresses, slash-trimmed once each. */
function linksIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<>()]+)/g)) {
    let url = m[1];
    if (!url && m[2]) {
      const s = m[2];
      let end = s.length;
      while (end > 0 && TRAILING_PUNCT.has(s.charCodeAt(end - 1))) end--;
      const prefixLen = s.charCodeAt(4) === 115 /* s */ ? 8 : 7;
      if (end > prefixLen) url = s.slice(0, end);
    }
    if (url) out.add(stripSlashes(url));
  }
  return out;
}

/**
 * What a reply's text shows of the run's cards: the cards its lines name, in order, and its sources (the sites of
 * those cards, then of the found pages it links to). Null when it names none and links to no found page.
 */
export function answerMetaOf(
  body: string,
  found: ReadonlyMap<string, AnswerCard>,
): { cards: AnswerCard[]; sources: AnswerSource[] } | null {
  if (found.size === 0) return null;
  const cards = answerRefs(body)
    .map((id) => found.get(id))
    .filter((c): c is AnswerCard => Boolean(c))
    .slice(0, ANSWER_CARDS_MAX);
  const linkSet = linksIn(body);
  const linked: AnswerCard[] = [];
  if (linkSet.size > 0) {
    for (const c of found.values()) {
      if (c.url && linkSet.has(stripSlashes(c.url))) linked.push(c);
    }
  }
  const sources: AnswerSource[] = [];
  const seen = new Set<string>();
  for (const c of [...cards, ...linked]) {
    const url = c.kind === "place" ? (c.website ?? null) : c.url;
    const site = c.site ?? siteOf(url);
    if (!site || !url || seen.has(site) || c.kind === "image") continue;
    seen.add(site);
    sources.push({ site, url, title: c.title });
    if (sources.length >= ANSWER_SOURCES_MAX) break;
  }
  return cards.length > 0 || sources.length > 0 ? { cards, sources } : null;
}

/** `answerMetaOf` for a run's reply, read from its steps; null when the run found nothing to show. */
export async function answerMeta(
  db: Executor,
  run: { orgId: string; id: string },
  body: string,
): Promise<{ cards: AnswerCard[]; sources: AnswerSource[] } | null> {
  if (!body.includes("::") && !/https?:\/\//.test(body)) return null;
  return answerMetaOf(body, await runAnswerCards(db, run.orgId, run.id));
}

/**
 * One card of a run, for its picture (`answer-images`): from its steps, else from a message of the run that kept it
 * (`meta.cards`). Null when the run has no such card.
 */
export async function answerCardOf(
  db: Executor,
  where: { orgId: string; runId: string; channelId: string; createdAt?: Date | null; finishedAt?: Date | null },
  id: string,
): Promise<AnswerCard | null> {
  const fromSteps = (await runAnswerCards(db, where.orgId, where.runId)).get(id);
  if (fromSteps) return fromSteps;
  const rows = await db
    .select({ cards: sql<unknown>`${messages.meta}->'cards'` })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, where.orgId),
        // Messages are partitioned by created_at and indexed by channel: pass the run's window so Postgres prunes partitions.
        eq(messages.channelId, where.channelId),
        eq(messages.agentRunId, where.runId),
        ...(where.createdAt ? [gte(messages.createdAt, new Date(where.createdAt.getTime() - PLACE_KEPT_MS))] : []),
        ...(where.finishedAt ? [lte(messages.createdAt, new Date(where.finishedAt.getTime() + 60_000))] : []),
        sql`jsonb_typeof(${messages.meta}->'cards') = 'array'`,
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(5);
  for (const r of rows) {
    const card = (Array.isArray(r.cards) ? (r.cards as unknown[]) : []).find(
      (c): c is AnswerCard => isCard(c) && c.id === id,
    );
    if (card) return card;
  }
  return null;
}

/** Test seam: forget the numbering held in memory. */
export function resetAnswerIds() {
  counters.clear();
}

/**
 * A card of a run, for a person who sees the run's conversation (`requireChannelAccess`): what `answer-images` loads
 * the picture of. Null when the run or the card isn't there.
 */
export async function answerCardForViewer(
  db: Database,
  who: { userId: string; orgId: string },
  runId: string,
  cardId: string,
): Promise<AnswerCard | null> {
  const [run] = await db
    .select({
      channelId: schema.agentRuns.channelId,
      createdAt: schema.agentRuns.createdAt,
      finishedAt: schema.agentRuns.finishedAt,
    })
    .from(schema.agentRuns)
    .where(and(eq(schema.agentRuns.orgId, who.orgId), eq(schema.agentRuns.id, runId)));
  if (!run) return null;
  await requireChannelAccess(db, who.userId, who.orgId, run.channelId);
  return answerCardOf(
    db,
    { orgId: who.orgId, runId, channelId: run.channelId, createdAt: run.createdAt, finishedAt: run.finishedAt },
    cardId,
  );
}
