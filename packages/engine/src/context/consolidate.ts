import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, lt, lte, ne, or, schema, sql } from "@dougbot/db";
import { isPlaybook } from "../audience";
import { checkGuardrailPause } from "../guardrails";
import { enqueue } from "../outbox";
import {
  accessSql,
  type ContextItem,
  isAccess,
  isVerified,
  mergeEvidence,
  type NewContextItem,
  SAME_ITEM_SIMILARITY,
  wordSet,
  wordSetSimilarity,
} from "./items";
import { decide, findCandidates, judgeRelations } from "./judgments";
import { learnConfig } from "./learn";
import { decayAgentSkills, promoteHowTos, shareAcrossAgents } from "./learned-skills";
import { memoryReviewSettingsOf } from "./memory-review";
import { proposeFromItem } from "./proposals";
import { REFLECT_DEFAULTS } from "./reflect";
import { type ContextDeps, ensurePeriodSummary, judgeOf, summaryModelReady } from "./summaries";

const { contextItems, messages, organizations, organizationSettings, threadReflections, channels } = schema;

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
export async function duplicatePairs<T extends { id: string; content: string }>(items: T[]): Promise<[T, T][]> {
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
  const matches: [T, T][][] = [];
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
      matches[first] ??= [];
      (matches[first] as [T, T][]).push([items[first] as T, items[i] as T]);
      continue;
    }
    for (const word of prefix) {
      const positions = index.get(word);
      if (positions) positions.push(i);
      else index.set(word, [i]);
    }
  }
  return matches.flat();
}

/** Both daily passes must carry every source forward. A weak source stays
 * weak across any number of pairwise merges. */
function mergedFields(keep: ContextItem, dup: ContextItem, now: Date) {
  const evidence = mergeEvidence(keep.evidence, dup.evidence);
  const trust: ContextItem["trust"] = keep.trust === "low" || dup.trust === "low" ? "low" : "high";
  return {
    evidence,
    trust,
    verified: trust === "high" && (evidence.length === 0 ? keep.verified : isVerified(evidence)),
    recurrence: keep.recurrence + dup.recurrence,
    confidence: Math.max(keep.confidence, dup.confidence),
    relevance: Math.max(keep.relevance, dup.relevance),
    sourceIds: [...new Set([...keep.sourceIds, ...dup.sourceIds])],
    updatedAt: now,
  };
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
    const weekStart = new Date(now.getTime() - 7 * 86_400_000);
    const busy = await db
      .select({ channelId: messages.channelId, n: sql<number>`count(*)::int` })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(
        and(
          eq(messages.orgId, orgId),
          sql`${messages.createdAt} >= ${weekStart.toISOString()}::timestamptz`,
          isNull(channels.archivedAt),
        ),
      )
      .groupBy(messages.channelId);
    for (const c of busy.filter((b) => b.n >= 30)) {
      await ensurePeriodSummary(deps, orgId, c.channelId, { from: weekStart, to: now }).catch(() => null);
    }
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
    .select()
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
    .orderBy(asc(contextItems.createdAt));
  const groups = new Map<string, typeof active>();
  for (const item of active) {
    if (SUMMARY_KINDS.has(item.kind)) continue;
    // Same visibility and holder as an inline write, before the pairwise scan.
    const key = JSON.stringify([
      item.kind,
      item.agentId,
      item.scopeType,
      item.scopeType === "person" || (item.scopeType === "channel" && item.scopeId?.includes(":tab:"))
        ? item.scopeId
        : null,
      item.kind === "rule" ? item.createdById : null,
      isAccess(item) ? item.subjectKey : null,
      [...new Set(item.channelIds)].sort(),
    ]);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  for (const items of groups.values()) {
    for (const [keep, dup] of await duplicatePairs(items)) {
      const fields = mergedFields(keep, dup, now);
      await db.transaction(async (tx) => {
        await tx.update(contextItems).set(fields).where(eq(contextItems.id, keep.id));
        await tx
          .update(contextItems)
          .set({ status: "archived", supersededBy: keep.id, updatedAt: now })
          .where(eq(contextItems.id, dup.id));
        for (const id of [keep.id, dup.id])
          await enqueue(tx, { orgId, kind: "search.index", payload: { kind: "context_item", sourceId: id } });
      });
      Object.assign(keep, fields);
      merged++;
    }
  }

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
  for (const s of [...stale, ...fleeting, ...unconfirmed])
    await enqueue(db, { orgId, kind: "search.index", payload: { kind: "context_item", sourceId: s.id } });

  // Last week's summary per channel that was busy (≥ 30 messages).
  const weekStart = new Date(now.getTime() - 7 * 86_400_000);
  const busy = await db
    .select({ channelId: messages.channelId, n: sql<number>`count(*)::int` })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(
      and(
        eq(messages.orgId, orgId),
        sql`${messages.createdAt} >= ${weekStart.toISOString()}::timestamptz`,
        isNull(channels.archivedAt),
      ),
    )
    .groupBy(messages.channelId);
  for (const c of busy.filter((b) => b.n >= 30)) {
    await ensurePeriodSummary(deps, orgId, c.channelId, { from: weekStart, to: now }).catch(() => null);
  }

  let proposals = 0;
  const candidates = await db
    .select()
    .from(contextItems)
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        isNull(contextItems.proposedAt),
        eq(contextItems.trust, "high"),
        eq(contextItems.verified, true),
        inArray(contextItems.kind, ["lesson", "preference", "decision", "fact"]),
      ),
    );
  // Nobody is asked to confirm the agent's own technical lessons (its playbook).
  for (const item of candidates) if (!isPlaybook(item) && (await proposeFromItem(deps, item))) proposals++;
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
    .orderBy(asc(contextItems.updatedAt))
    .limit(DAILY_JUDGING.maxItems);
  const gone = new Set<string>();
  for (const item of recent) {
    if (SUMMARY_KINDS.has(item.kind) || gone.has(item.id)) continue;
    const input = asNew(item);
    const candidates = (await findCandidates(db, input)).filter(
      (c) =>
        c.id !== item.id &&
        !gone.has(c.id) &&
        !item.relatedIds.includes(c.id) &&
        // Each pair once, from its newer side (ties by id).
        (c.createdAt.getTime() < item.createdAt.getTime() ||
          (c.createdAt.getTime() === item.createdAt.getTime() && c.id < item.id)),
    );
    if (candidates.length === 0) continue;
    let plan: ReturnType<typeof decide>;
    try {
      plan = decide(input, await judgeRelations(judge, input, candidates));
    } catch {
      return out; // no Jev (or it's down): try again on the next run
    }
    const touched = await db.transaction(async (tx) => {
      if (plan.action === "create") {
        if (plan.related.length === 0) return [];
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
          .set(mergedFields(winner, loser, now))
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
      for (const id of [winner.id, loser.id])
        await enqueue(tx, { orgId, kind: "search.index", payload: { kind: "context_item", sourceId: id } });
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
  // Orgs with background memory review enabled (`interval` in 10/20/40) disable thread reflection (ADR doug-0096).
  // Filter to reflection-enabled orgs first so workspaces using memory review skip scanning `messages` altogether.
  const eligibleOrgs = await deps.db
    .select({ id: organizations.id })
    .from(organizations)
    .leftJoin(organizationSettings, eq(organizationSettings.orgId, organizations.id))
    .where(sql`coalesce(${organizationSettings.memoryReviewInterval}, 0) not in (10, 20, 40)`);
  if (eligibleOrgs.length === 0) return 0;

  const idleBefore = new Date(now.getTime() - cfg.idleMinutes * 60_000);
  const lookback = new Date(now.getTime() - 7 * 86_400_000);
  const idle = deps.db
    .select({
      orgId: messages.orgId,
      threadId: messages.threadId,
      last: sql<string>`max(${messages.createdAt})`.as("last"),
    })
    .from(messages)
    .where(
      and(
        inArray(
          messages.orgId,
          eligibleOrgs.map((o) => o.id),
        ),
        sql`${messages.threadId} is not null`,
        sql`${messages.createdAt} >= ${lookback.toISOString()}::timestamptz`,
      ),
    )
    .groupBy(messages.orgId, messages.threadId)
    .having(sql`max(${messages.createdAt}) < ${idleBefore.toISOString()}::timestamptz and count(*) >= 2`)
    .as("idle");

  // Filter out threads already at cap or covered up to their latest message before LIMIT 500 so they neither
  // waste round trips nor starve newer idle threads behind them.
  const threads = await deps.db
    .select({
      orgId: idle.orgId,
      threadId: idle.threadId,
      last: idle.last,
    })
    .from(idle)
    .leftJoin(threadReflections, eq(threadReflections.threadRootId, idle.threadId))
    .where(
      sql`${threadReflections.threadRootId} is null or (
        ${threadReflections.runs} < ${cfg.maxPerThread}
        and (${threadReflections.coveredUntil} is null
          or date_trunc('milliseconds', ${threadReflections.coveredUntil}) < date_trunc('milliseconds', ${idle.last}))
      )`,
    )
    .limit(500);
  if (threads.length === 0) return 0;

  let queued = 0;
  // Per workspace, once a sweep: no model to reflect with, no job that would only fail (ADR 0167).
  const ready = new Map<string, boolean>();
  for (const t of threads) {
    if (!t.threadId) continue;
    if (!ready.has(t.orgId)) {
      const review = await memoryReviewSettingsOf(deps.db, t.orgId);
      const paused = await checkGuardrailPause(deps.db, t.orgId, { personWaiting: false });
      ready.set(t.orgId, !paused && review.interval === 0 && (await summaryModelReady(deps, t.orgId)));
    }
    if (!ready.get(t.orgId)) continue;
    await enqueue(deps.db, {
      orgId: t.orgId,
      kind: "context.reflect",
      payload: { threadRootId: t.threadId },
      dedupeKey: `context.reflect:${t.threadId}:${new Date(t.last).getTime()}`,
    });
    queued++;
  }
  return queued;
}
