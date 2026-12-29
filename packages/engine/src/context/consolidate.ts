import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, type Database, eq, inArray, isNull, lt, lte, ne, or, schema, sql } from "@dougbot/db";
import { isPlaybook } from "../audience";
import { groupBy } from "../groups";
import { checkGuardrailPause } from "../guardrails";
import { type EnqueueInput, enqueueMany, enqueueMissing } from "../outbox";
import { enqueueIndexes } from "../search";
import {
  accessSql,
  type ContextItem,
  isAccess,
  isVerified,
  lockMemories,
  type MemorySnapshot,
  memorySnapshot,
  mergeEvidence,
  type NewContextItem,
  normalizeSubject,
  SAME_ITEM_SIMILARITY,
  wordSet,
  wordSetSimilarity,
} from "./items";
import { candidatePool, decide, judgeRelations, kindFamily } from "./judgments";
import { learnConfig } from "./learn";
import { decayAgentSkills, promoteHowTos, shareAcrossAgents } from "./learned-skills";
import { memoryReviewSettingsOf } from "./memory-review";
import { isPromotable, proposeFromItem } from "./proposals";
import { REFLECT_DEFAULTS } from "./reflect";
import { type ContextDeps, ensurePeriodSummary, judgeOf, summaryModelReady } from "./summaries";

const { contextItems, messages, threadReflections, channels } = schema;

/** Relevance decays this much per run for items unused in a week; archived below the floor after a month. */
export const DECAY = { factor: 0.95, unusedDays: 7, archiveBelow: 0.1, archiveAfterDays: 30 };

/**
 * A low-trust note, lesson or fact an agent saved on its own and never used again this long after is archived
 * (restorable in the Memory tab): a fleeting lesson doesn't stay (ADR 0120 addendum).
 */
export const LEARNED_EXPIRE_DAYS = 14;

/** An unconfirmed fact unused this long is archived (ADR 0167). */
export const UNCONFIRMED_FACT_DAYS = 30;

/** The daily `context.consolidate` jobs start over this long after the tick, so every workspace's doesn't land at once. */
export const CONSOLIDATE_SPREAD_MS = 6 * 3600_000;

/** When a workspace's daily consolidation runs: a stable offset into the spread, from a hash of its id. */
export const consolidateRunAt = (orgId: string, tickAt: Date) =>
  new Date(tickAt.getTime() + (createHash("sha256").update(orgId).digest().readUInt32BE(0) % CONSOLIDATE_SPREAD_MS));

/** Same unsigned first four bytes as consolidateRunAt, with one key per workspace and UTC day. */
export function enqueueConsolidations(db: Database, now = new Date()) {
  const tick = now.toISOString();
  return enqueueMissing(
    db,
    "context.consolidate",
    sql`
    select id, 'context.consolidate:' || id || ':' || ${tick.slice(0, 10)}::text, '{}'::jsonb,
      ${tick}::timestamptz + interval '1 millisecond' *
        (('x' || left(encode(sha256(convert_to(id::text,'UTF8')), 'hex'),8))::bit(32)::bigint % ${CONSOLIDATE_SPREAD_MS})
    from ${schema.organizations}`,
  );
}

/** Yield during indexing as well as when many notes share the same prefix. */
const PAIRS_PER_YIELD = 5_000;
const NOTES_PER_YIELD = 24;
const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A Jaccard match shares at least ceil(threshold * size) words with each set.
 * In any common order, its first shared word must therefore occur within
 * size - ceil(threshold * size) + 1 words of both. Index these prefixes
 * rarest first and still check the exact similarity for every candidate.
 */
async function duplicateGroups<T extends { id: string; content: string }>(items: T[]): Promise<[T, ...T[]][]> {
  if (items.length < 2) return [];
  // On small groups one shared bucket costs less than counting and sorting the words.
  const indexed = items.length > 48;
  const frequency = new Map<string, number>();
  const sets: Set<string>[] = [];
  for (const [i, item] of items.entries()) {
    if (indexed && i && i % NOTES_PER_YIELD === 0) await yieldTurn();
    const words = wordSet(item.content);
    sets.push(words);
    if (indexed) for (const w of words) frequency.set(w, (frequency.get(w) ?? 0) + 1);
  }
  const rank = (a: string, b: string) =>
    (frequency.get(a) ?? 0) - (frequency.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
  const index = new Map<string, number[]>();
  const seen = new Uint32Array(items.length);
  const matches: [T, ...T[]][] = [];
  let compared = 0;
  for (const [i, words] of sets.entries()) {
    if (indexed && i && i % NOTES_PER_YIELD === 0) await yieldTurn();
    // The empty string is not a word. Two empty word sets match one another.
    const length = words.size - Math.ceil(words.size * SAME_ITEM_SIMILARITY) + 1;
    const prefix = indexed && words.size ? [...words].sort(rank).slice(0, length) : [""];
    let first = i;
    for (const word of prefix) {
      for (const j of index.get(word) ?? []) {
        if (j >= first) break;
        if (++compared % PAIRS_PER_YIELD === 0) await yieldTurn();
        if (seen[j] === i) continue;
        seen[j] = i;
        const other = sets[j] as Set<string>;
        if (Math.min(words.size, other.size) < Math.max(words.size, other.size) * SAME_ITEM_SIMILARITY) continue;
        if (wordSetSimilarity(words, other) >= SAME_ITEM_SIMILARITY) first = j;
      }
    }
    if (first < i) {
      // Emit in survivor order, then duplicate order. A duplicate never becomes a candidate.
      const group = matches[first];
      if (group) group.push(items[i] as T);
      else matches[first] = [items[first] as T, items[i] as T];
      continue;
    }
    for (const word of prefix) {
      const positions = index.get(word);
      if (positions) positions.push(i);
      else index.set(word, [i]);
    }
  }
  return matches.filter(Boolean);
}

export async function duplicatePairs<T extends { id: string; content: string }>(items: T[]): Promise<[T, T][]> {
  return (await duplicateGroups(items)).flatMap(([keep, ...copies]) => copies.map((dup): [T, T] => [keep, dup]));
}

/** Fold each survivor once, in encounter order. Rewriting the growing evidence after every pair was quadratic. */
function mergedFields(keep: ContextItem, copies: ContextItem[]) {
  const rows = [keep, ...copies];
  const evidence = mergeEvidence(rows.flatMap((r) => r.evidence));
  const trust: ContextItem["trust"] = rows.some((r) => r.trust === "low") ? "low" : "high";
  return {
    evidence,
    trust,
    verified: trust === "high" && (evidence.length === 0 ? keep.verified : isVerified(evidence)),
    recurrence: copies.reduce((n, r) => n + r.recurrence, keep.recurrence),
    confidence: copies.reduce((v, r) => Math.max(v, r.confidence), keep.confidence),
    relevance: copies.reduce((v, r) => Math.max(v, r.relevance), keep.relevance),
    sourceIds: [...new Set(rows.flatMap((r) => r.sourceIds))],
  };
}

type DuplicateGroup = [MemorySnapshot, ...MemorySnapshot[]];

async function mergeDuplicates(db: ContextDeps["db"], orgId: string, groups: DuplicateGroup[], now: Date) {
  return db.transaction(async (tx) => {
    const unchanged = await lockMemories(tx, orgId, groups.flat());
    const valid = groups.filter((group) => group.every(unchanged));
    if (!valid.length) return 0;
    const changes = valid.map(([keep, ...copies]) => ({ target: keep.id, ...mergedFields(keep, copies) }));
    const archived = valid.flatMap(([keep, ...copies]) => copies.map((row) => ({ target: row.id, survivor: keep.id })));
    const match = and(eq(contextItems.orgId, orgId), sql`${contextItems.id}=v.target`);
    await tx
      .update(contextItems)
      .set({
        evidence: sql`v.evidence`,
        trust: sql`v.trust`,
        verified: sql`v.verified`,
        recurrence: sql`v.recurrence`,
        confidence: sql`v.confidence`,
        relevance: sql`v.relevance`,
        sourceIds: sql`v."sourceIds"`,
        updatedAt: now,
      })
      .from(sql`jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) v(target uuid,evidence jsonb,trust context_trust,
      verified boolean,recurrence int,confidence real,relevance real,"sourceIds" uuid[])`)
      .where(match);
    await tx
      .update(contextItems)
      .set({ status: "archived", supersededBy: sql`v.survivor`, updatedAt: now })
      .from(sql`jsonb_to_recordset(${JSON.stringify(archived)}::jsonb) v(target uuid,survivor uuid)`)
      .where(match);
    await enqueueIndexes(
      tx,
      orgId,
      "context_item",
      valid.flatMap((group) => group.map((r) => r.id)),
    );
    return archived.length;
  });
}

const PERIOD_SUMMARY_CONCURRENCY = 3;

async function refreshSummaries(deps: ContextDeps, orgId: string, now: Date) {
  // Last week's summary per channel that was busy (≥ 30 messages).
  const weekStart = new Date(now.getTime() - 7 * 86_400_000);
  const busy = await deps.db
    .select({ channelId: messages.channelId })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(
      and(
        eq(messages.orgId, orgId),
        sql`${messages.createdAt} >= ${weekStart.toISOString()}::timestamptz`,
        isNull(channels.archivedAt),
      ),
    )
    .groupBy(messages.channelId)
    .having(sql`count(*) >= 30`);
  if (busy.length === 0) return;
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= busy.length) return;
      const target = busy[i];
      if (target)
        await ensurePeriodSummary(deps, orgId, target.channelId, { from: weekStart, to: now }).catch(() => null);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PERIOD_SUMMARY_CONCURRENCY, busy.length) }, worker));
}

// Both daily passes respect the same holders, tabs, people and rule authors as memoryScope.
// Exact duplicates also require identical channels. The judge may link across channels.
function dailyScope(item: ContextItem, subject?: string) {
  const { kind, agentId, scopeType, scopeId, createdById, channelIds } = item;
  const subjectKey = subject ?? item.subjectKey;
  return JSON.stringify([
    subject === undefined ? kind : kindFamily(kind),
    agentId,
    scopeType,
    scopeType === "person" || (scopeType === "channel" && scopeId?.includes(":tab:")) ? scopeId : null,
    kind === "rule" ? createdById : null,
    isAccess({ kind, agentId, subjectKey }) ? subjectKey : null,
    subject === undefined ? [...new Set(channelIds)].sort() : null,
  ]);
}

/**
 * Periodic job `context.consolidate` per organization:
 * 1. dedupe near-identical active items in the same scope (the older keeps
 *    the evidence of both; the newer is archived, pointing at it);
 * 1b. by meaning (ADR 0028, Jev only): items written or changed since the
 *    last runs are compared with their neighbours, as on write, so what the
 *    write missed (an item written before its twin, a judge that was down)
 *    is settled here;
 * 2. decay the relevance of unused items and archive stale ones (pinned items
 *    never decay; archived ones stay reachable through `expand`);
 * 3. refresh last week's period summaries of busy channels;
 * 4. propose promotions for items that became strong enough;
 * 5. what agents learned (ADR 0120): low-trust lessons never reused in `LEARNED_EXPIRE_DAYS` are archived, how-tos
 *    reused enough become skills, what two agents learned alike becomes the team's, agent-made skills unused for a
 *    month are archived.
 */
export async function consolidateOrg(deps: ContextDeps, orgId: string, now = new Date()) {
  const { db } = deps;
  // When the single background reviewer is active (docs/adr/doug-0096-memory-reviewer.md), skip all context_items
  // mutations and skill promotion/decay, while keeping `ensurePeriodSummary` for history recall.
  if ((await memoryReviewSettingsOf(db, orgId)).interval > 0) {
    await refreshSummaries(deps, orgId, now);
    return {
      merged: 0,
      archived: 0,
      expired: 0,
      unconfirmed: 0,
      proposals: 0,
      linked: 0,
      skills: 0,
      shared: 0,
      skillsArchived: 0,
    };
  }
  let merged = 0;
  const active = await db
    .select(memorySnapshot)
    .from(contextItems)
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        isNull(contextItems.supersededBy),
        // A strategy is replaced only by another (docs/adr/doug-0173-strategy-in-force.md).
        isNull(contextItems.strategy),
      ),
    )
    .orderBy(asc(contextItems.createdAt), asc(contextItems.id));
  const groups = groupBy(active, (item) => (SUMMARY_KINDS.has(item.kind) ? undefined : dailyScope(item)));
  // Bound locks per transaction, keeping every survivor and its copies together even for a very large group.
  let batch: DuplicateGroup[] = [];
  let size = 0;
  for (const items of groups.values()) {
    for (const group of await duplicateGroups(items)) {
      if (size && size + group.length > 1000) {
        merged += await mergeDuplicates(db, orgId, batch, now);
        batch = [];
        size = 0;
      }
      batch.push(group);
      size += group.length;
    }
  }
  if (size) merged += await mergeDuplicates(db, orgId, batch, now);

  const judged = await consolidateByMeaning(deps, orgId, now).catch(() => ({ moved: 0, linked: 0 }));
  merged += judged.moved;

  const unusedSince = new Date(now.getTime() - DECAY.unusedDays * 86_400_000);
  await db
    .update(contextItems)
    .set({ relevance: sql`${contextItems.relevance} * ${DECAY.factor}` })
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        eq(contextItems.pinned, false),
        or(
          lt(contextItems.lastUsedAt, unusedSince),
          and(isNull(contextItems.lastUsedAt), lt(contextItems.createdAt, unusedSince)),
        ),
      ),
    );
  const stale = await db
    .update(contextItems)
    .set({ status: "archived", updatedAt: now })
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        eq(contextItems.pinned, false),
        // Only requests that match bring an item back now (ADR 0167): what a person said stays until they take it back.
        ne(contextItems.createdByKind, "person"),
        lt(contextItems.relevance, DECAY.archiveBelow),
        lt(contextItems.createdAt, new Date(now.getTime() - DECAY.archiveAfterDays * 86_400_000)),
      ),
    )
    .returning({ id: contextItems.id });
  const expireBefore = new Date(now.getTime() - LEARNED_EXPIRE_DAYS * 86_400_000);
  const fleeting = await db
    .update(contextItems)
    .set({ status: "archived", updatedAt: now })
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        eq(contextItems.pinned, false),
        eq(contextItems.trust, "low"),
        eq(contextItems.createdByKind, "agent"),
        sql`${contextItems.agentId} is not null`,
        inArray(contextItems.kind, ["note", "lesson", "fact"]),
        eq(contextItems.useCount, 0),
        lte(contextItems.recurrence, 1),
        lt(contextItems.createdAt, expireBefore),
        // A person who restored it gives it another full stretch, not a daily re-archive.
        lt(contextItems.updatedAt, expireBefore),
      ),
    )
    .returning({ id: contextItems.id });
  // A fact no person or outcome confirmed that no request matched or opened for a month goes (ADR 0167): restorable
  // in the Memory tab. Who holds which access is read in every run, and a person's restore starts a new month.
  const monthAgo = new Date(now.getTime() - UNCONFIRMED_FACT_DAYS * 86_400_000);
  const unconfirmed = await db
    .update(contextItems)
    .set({ status: "archived", updatedAt: now })
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        eq(contextItems.pinned, false),
        eq(contextItems.kind, "fact"),
        eq(contextItems.verified, false),
        sql`not ${accessSql()}`,
        or(
          lt(contextItems.lastUsedAt, monthAgo),
          and(isNull(contextItems.lastUsedAt), lt(contextItems.createdAt, monthAgo)),
        ),
        lt(contextItems.updatedAt, monthAgo),
      ),
    )
    .returning({ id: contextItems.id });
  await enqueueIndexes(
    db,
    orgId,
    "context_item",
    [...stale, ...fleeting, ...unconfirmed].map((row) => row.id),
  );

  await refreshSummaries(deps, orgId, now);

  let proposals = 0;
  const candidates = await db
    .select()
    .from(contextItems)
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        isNull(contextItems.supersededBy),
        isNull(contextItems.proposedAt),
        eq(contextItems.trust, "high"),
        eq(contextItems.verified, true),
        ne(contextItems.scopeType, "person"),
        inArray(contextItems.kind, ["lesson", "preference", "decision", "fact"]),
        or(ne(contextItems.kind, "fact"), isNull(contextItems.agentId)),
      ),
    );
  // Nobody is asked to confirm the agent's own technical lessons (its playbook).
  for (const item of candidates) {
    if (!isPlaybook(item) && isPromotable(item) && (await proposeFromItem(deps, item))) proposals++;
  }
  const skills = await promoteHowTos(deps, orgId, learnConfig(deps).skillAfter).catch(() => 0);
  const shared = await shareAcrossAgents(deps, orgId).catch(() => 0);
  const skillsArchived = await decayAgentSkills(deps, orgId, now).catch(() => 0);
  return {
    merged,
    archived: stale.length,
    expired: fleeting.length,
    unconfirmed: unconfirmed.length,
    proposals,
    linked: judged.linked,
    skills,
    shared,
    skillsArchived,
  };
}

/** Items re-judged per org and run, and how far back "recent" goes (a missed day is caught up). */
export const DAILY_JUDGING = { maxItems: 100, sinceDays: 2 };

const SUMMARY_KINDS = new Set(["thread_summary", "period_summary", "entity_profile"]);

/** An existing item as if it were being written now (the newer side of each comparison). */
const asNew = (item: ContextItem): NewContextItem => ({
  orgId: item.orgId,
  kind: item.kind,
  scopeType: item.scopeType as NewContextItem["scopeType"],
  scopeId: item.scopeId,
  agentId: item.agentId,
  subject: item.subjectKey,
  createdById: item.createdById,
  title: item.title ?? undefined,
  content: item.content,
  channelIds: item.channelIds,
  evidence: item.evidence,
  trust: item.trust as NewContextItem["trust"],
  confidence: item.confidence,
});

/**
 * The daily pass by meaning: each recent item against its older neighbours
 * (pairs already linked are skipped), with the write's policy (`decide`).
 * One move per item; the loser is archived pointing at the winner, so
 * history stays and a person can bring it back. Needs Jev (calibrated
 * requests): without it nothing happens here.
 */
export async function consolidateByMeaning(deps: ContextDeps, orgId: string, now = new Date()) {
  const out = { moved: 0, linked: 0 };
  const { db } = deps;
  const judge = judgeOf(deps);
  const since = new Date(now.getTime() - DAILY_JUDGING.sinceDays * 86_400_000);
  const recent = await db
    .select()
    .from(contextItems)
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        isNull(contextItems.supersededBy),
        isNull(contextItems.strategy),
        sql`${contextItems.updatedAt} >= ${since.toISOString()}::timestamptz`,
      ),
    )
    .orderBy(asc(contextItems.updatedAt), asc(contextItems.id))
    .limit(DAILY_JUDGING.maxItems);
  const gone = new Set<string>();
  const pools = new Map<string, Awaited<ReturnType<typeof candidatePool>>>();
  for (const seed of recent) {
    if (SUMMARY_KINDS.has(seed.kind) || gone.has(seed.id)) continue;
    const subject = normalizeSubject(seed.subjectKey);
    const key = dailyScope(seed, subject);
    let pool = pools.get(key);
    if (!pool) {
      pool = await candidatePool(db, asNew(seed), subject);
      if (pools.size >= 8) pools.clear();
      pools.set(key, pool);
    }
    // A previous merge into this item may have added evidence since the initial scan.
    const item = pool.rows.find((row) => row.id === seed.id) ?? seed;
    const before = item.createdAt.getTime();
    const linked = new Set(item.relatedIds);
    const candidates = pool.rank(
      item,
      subject,
      (c) =>
        !linked.has(c.id) && (c.createdAt.getTime() < before || (c.createdAt.getTime() === before && c.id < item.id)),
    );
    if (candidates.length === 0) continue;
    const input = asNew(item);
    let plan: ReturnType<typeof decide>;
    try {
      plan = decide(input, await judgeRelations(judge, input, candidates));
    } catch {
      return out; // no Jev (or it's down): try again on the next run
    }
    if (plan.action === "create" && !plan.related.length) continue;
    pools.clear();
    const touched = await db.transaction(async (tx) => {
      // The judge runs without locks. Recheck both sides in a fixed lock order before using its answer.
      const expected = new Map([item, ...candidates].map((row) => [row.id, row]));
      const ids = [item.id, ...(plan.action === "create" ? plan.related : [plan.target.id])];
      const locked = await tx
        .select()
        .from(contextItems)
        .where(and(eq(contextItems.orgId, orgId), inArray(contextItems.id, ids)))
        .orderBy(asc(contextItems.id))
        .for("update");
      if (locked.length !== ids.length || locked.some((row) => !isDeepStrictEqual(row, expected.get(row.id))))
        return [];
      if (plan.action === "create") {
        await tx
          .update(contextItems)
          .set({ relatedIds: [...new Set([...item.relatedIds, ...plan.related])] })
          .where(eq(contextItems.id, item.id));
        await tx
          .update(contextItems)
          .set({
            relatedIds: sql`array_append(array_remove(${contextItems.relatedIds}, ${item.id}::uuid), ${item.id}::uuid)`,
          })
          .where(inArray(contextItems.id, plan.related));
        out.linked += plan.related.length;
        return [];
      }
      const target = plan.target;
      // merge: the older keeps both; supersede, or a resolve the newer wins: the newer stays.
      const [winner, loser] =
        plan.action === "merge" || (plan.action === "resolve" && plan.winner === "old")
          ? [target, item]
          : [item, target];
      if (plan.action === "merge") {
        await tx
          .update(contextItems)
          .set({ ...mergedFields(winner, [loser]), updatedAt: now })
          .where(eq(contextItems.id, winner.id));
      } else {
        await tx
          .update(contextItems)
          .set({ relatedIds: [...new Set([...winner.relatedIds, loser.id])], updatedAt: now })
          .where(eq(contextItems.id, winner.id));
      }
      await tx
        .update(contextItems)
        .set({
          status: "archived",
          supersededBy: winner.id,
          relatedIds: [...new Set([...loser.relatedIds, winner.id])],
          updatedAt: now,
        })
        .where(and(eq(contextItems.id, loser.id), eq(contextItems.status, "active")));
      await enqueueIndexes(tx, orgId, "context_item", [winner.id, loser.id]);
      return [loser.id];
    });
    for (const id of touched) gone.add(id);
    out.moved += touched.length;
  }
  return out;
}

/**
 * Periodic sweep (all orgs): enqueue reflection for threads that went idle
 * since their last reflection, within the per-thread cap.
 */
export async function enqueueIdleReflections(deps: ContextDeps, now = new Date()) {
  const cfg = { ...REFLECT_DEFAULTS, ...deps.reflect };
  const idleBefore = new Date(now.getTime() - cfg.idleMinutes * 60_000);
  const lookback = new Date(now.getTime() - 7 * 86_400_000);
  const threads = await deps.db
    .select({
      orgId: messages.orgId,
      threadId: messages.threadId,
      last: sql<string>`max(${messages.createdAt})`,
      n: sql<number>`count(*)::int`,
    })
    .from(messages)
    .where(
      and(sql`${messages.threadId} is not null`, sql`${messages.createdAt} >= ${lookback.toISOString()}::timestamptz`),
    )
    .groupBy(messages.orgId, messages.threadId)
    .having(sql`max(${messages.createdAt}) < ${idleBefore.toISOString()}::timestamptz and count(*) >= 2`)
    .limit(500);
  let queued = 0;
  // Every thread's state in one read: most of a sweep's threads are already covered, and come back on each sweep for
  // a week, so asking one at a time was up to 500 round trips every time to queue nothing.
  const roots = threads.flatMap((t) => (t.threadId ? [t.threadId] : []));
  const states = new Map(
    roots.length === 0
      ? []
      : (await deps.db.select().from(threadReflections).where(inArray(threadReflections.threadRootId, roots))).map(
          (s) => [s.threadRootId, s] as const,
        ),
  );
  // Per workspace, once a sweep: no model to reflect with, no job that would only fail (ADR 0167).
  const ready = new Map<string, boolean>();
  const toEnqueue: EnqueueInput[] = [];
  for (const t of threads) {
    if (!t.threadId) continue;
    if (!ready.has(t.orgId)) {
      const review = await memoryReviewSettingsOf(deps.db, t.orgId);
      const paused = await checkGuardrailPause(deps.db, t.orgId, { personWaiting: false });
      ready.set(t.orgId, !paused && review.interval === 0 && (await summaryModelReady(deps, t.orgId)));
    }
    if (!ready.get(t.orgId)) continue;
    const state = states.get(t.threadId);
    if (state && (state.runs >= cfg.maxPerThread || (state.coveredUntil && state.coveredUntil >= new Date(t.last))))
      continue;
    toEnqueue.push({
      orgId: t.orgId,
      kind: "context.reflect",
      payload: { threadRootId: t.threadId },
      dedupeKey: `context.reflect:${t.threadId}:${new Date(t.last).getTime()}`,
    });
  }
  await enqueueMany(deps.db, toEnqueue);
  queued = toEnqueue.length;
  return queued;
}
