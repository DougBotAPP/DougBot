import { and, type Database, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { caches } from "../cache";
import type { Judge } from "../judge";
import { enqueueBatch } from "../outbox";
import { type ContextItem, changesPermissions, looksLikeSecret } from "./items";
import {
  ESSENTIAL_MEMORY_BUDGET_CHARS,
  MEMORY_ITEM_LIMIT,
  type MemoryReviewOperation,
  redactForReview,
} from "./memory-review-prompt";
import { heldByPersonRuleSkill } from "./skill-rules";

const { agents, contextItems } = schema;

/**
 * Atomic application of background memory review operations (docs/adr/doug-0096-memory-reviewer.md).
 *
 * Enforces every safeguard in code inside one transaction (`forget` -> `update` -> `add`):
 * - Aborts all writes if `agents.memory_review_epoch` changed since snapshot.
 * - Never touches items with `createdByKind === "person"`, `userControlled === true`, `kind === "rule"`,
 *   modified since `snapshot.readAt`, not present in `snapshot.shownIds`, or altered by secret redaction.
 * - Enforces active item cap (200) and `essential` character budget (8,000).
 * - Enforces Right Hand per-person DM isolation (`scopeType: "person"`, `reach: "here"`, ADR 0137).
 * - Enforces twins / separate-operation reach (`fact`/`decision` stay `reach: "here"`, ADR doug-0013 / doug-0035).
 */

export interface MemoryReviewSnapshot {
  orgId: string;
  agentId: string;
  channelId: string;
  epoch: number;
  readAt: Date;
  /** Ids that were actually shown in `<memories>` to the reviewer (prevents forgetting unseen items). */
  shownIds: ReadonlySet<string>;
  /** True when the agent is the workspace's Right Hand (ADR 0137). */
  isRightHand: boolean;
  /** The human user in a 1:1 DM (required for Right Hand person-scoped memories). */
  dmPersonId: string | null;
  /** Whether the reviewed chat contained untrusted outside content. */
  trust: "high" | "low";
  /** Source message ids that backed this review. */
  sourceIds: string[];
  /** Bodies of person-rule / chat-written skills that already own task rules so memory stays out. */
  personRuleBodies?: readonly string[];
}

export interface MemoryReviewChange {
  action: "added" | "updated" | "forgotten" | "not_changed";
  itemId?: string;
  text: string;
  previousText?: string;
  inclusion?: "essential" | "searchable";
  reason?: string;
}

export interface ApplyMemoryReviewResult {
  abortedByEpoch: boolean;
  changes: MemoryReviewChange[];
}

function normalizeForDedupe(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function subjectKeyOf(text: string): string {
  const colon = text.indexOf(":");
  const head = colon > 0 && colon <= 60 ? text.slice(0, colon) : text.slice(0, 60);
  return normalizeForDedupe(head).slice(0, 80);
}

function isProtectedItem(item: ContextItem, readAt: Date): string | null {
  if (item.status !== "active" || item.supersededBy !== null) return "already_inactive";
  if (item.createdByKind === "person") return "person_written";
  if (item.userControlled) return "user_controlled";
  if (item.kind === "rule") return "rule";
  if (item.updatedAt.getTime() > readAt.getTime()) return "changed_since_read";
  if (redactForReview(item.content) !== item.content) return "redacted_content";
  return null;
}

export async function applyMemoryReview(
  deps: { db: Database; judge?: Judge },
  snapshot: MemoryReviewSnapshot,
  operations: readonly MemoryReviewOperation[],
): Promise<ApplyMemoryReviewResult> {
  if (operations.length === 0) return { abortedByEpoch: false, changes: [] };

  // Pre-filter updates and adds for secrets / redaction changes / permission changes before opening the transaction.
  const validOps: MemoryReviewOperation[] = [];
  for (const op of operations) {
    if (op.type === "forget") {
      validOps.push(op);
      continue;
    }
    const text = op.text.trim();
    if (!text) continue;
    if (looksLikeSecret(text) || redactForReview(text) !== text) continue;
    if (await changesPermissions(deps.judge, snapshot.orgId, text)) continue;
    validOps.push({ ...op, text });
  }
  if (validOps.length === 0) return { abortedByEpoch: false, changes: [] };

  const forgets = validOps.filter((o): o is Extract<MemoryReviewOperation, { type: "forget" }> => o.type === "forget");
  const updates = validOps.filter((o): o is Extract<MemoryReviewOperation, { type: "update" }> => o.type === "update");
  const adds = validOps.filter((o): o is Extract<MemoryReviewOperation, { type: "add" }> => o.type === "add");

  const result = await deps.db.transaction(async (tx) => {
    const tdb = tx as unknown as Database;

    // Lock agent row and check review epoch (aborts everything if memories were cleared/reverted mid-review).
    const [agent] = await tdb
      .select({ id: agents.id, memoryReviewEpoch: agents.memoryReviewEpoch })
      .from(agents)
      .where(and(eq(agents.orgId, snapshot.orgId), eq(agents.id, snapshot.agentId)))
      .for("update");
    if (!agent || agent.memoryReviewEpoch !== snapshot.epoch) {
      return { abortedByEpoch: true, changes: [] };
    }

    // Load all currently active memories for this agent (scoped to person when Right Hand DM).
    const activeRows = await tdb
      .select()
      .from(contextItems)
      .where(
        and(
          eq(contextItems.orgId, snapshot.orgId),
          eq(contextItems.agentId, snapshot.agentId),
          eq(contextItems.status, "active"),
          isNull(contextItems.supersededBy),
          snapshot.isRightHand && snapshot.dmPersonId
            ? and(eq(contextItems.scopeType, "person"), eq(contextItems.scopeId, snapshot.dmPersonId))
            : sql`${contextItems.scopeType} <> 'person'`,
        ),
      );

    const activeById = new Map<string, ContextItem>(activeRows.map((r) => [r.id, r]));
    const normalizedTexts = new Set<string>(activeRows.map((r) => normalizeForDedupe(r.content)));
    let activeCount = activeRows.length;
    let essentialChars = activeRows
      .filter((r) => r.inclusion === "essential")
      .reduce((sum, r) => sum + r.content.length, 0);

    const changes: MemoryReviewChange[] = [];
    const touchedIds = new Set<string>();
    const now = new Date();
    const evidence = snapshot.sourceIds.slice(-3).map((ref) => ({
      type: "agent" as const,
      ref,
      agentId: snapshot.agentId,
      at: now.toISOString(),
    }));

    // Plan all accepted operations in memory first so `agents FOR UPDATE` is held for only a handful of bulk statements.
    const forgetIds: string[] = [];
    // 1. FORGET
    for (const op of forgets) {
      if (!snapshot.shownIds.has(op.memoryId)) continue;
      const item = activeById.get(op.memoryId);
      if (!item) continue;
      const blocked = isProtectedItem(item, snapshot.readAt);
      if (blocked) {
        changes.push({ action: "not_changed", itemId: item.id, text: item.content, reason: blocked });
        continue;
      }
      forgetIds.push(item.id);
      activeById.delete(item.id);
      normalizedTexts.delete(normalizeForDedupe(item.content));
      activeCount = Math.max(0, activeCount - 1);
      if (item.inclusion === "essential") essentialChars = Math.max(0, essentialChars - item.content.length);
      changes.push({ action: "forgotten", itemId: item.id, text: item.content });
    }

    // 2. UPDATE
    const plannedUpdates = new Map<
      string,
      { id: string; content: string; subject_key: string; inclusion: "essential" | "searchable"; version: number }
    >();
    for (const op of updates) {
      if (!snapshot.shownIds.has(op.memoryId)) continue;
      const item = activeById.get(op.memoryId);
      if (!item) continue;
      const blocked = isProtectedItem(item, snapshot.readAt);
      if (blocked) {
        changes.push({
          action: "not_changed",
          itemId: item.id,
          text: op.text,
          previousText: item.content,
          reason: blocked,
        });
        continue;
      }
      const prevNorm = normalizeForDedupe(item.content);
      const nextNorm = normalizeForDedupe(op.text);
      const currentInclusion: "essential" | "searchable" = item.inclusion === "essential" ? "essential" : "searchable";
      let nextInclusion: "essential" | "searchable" = op.inclusion ?? currentInclusion;
      if (prevNorm === nextNorm && nextInclusion === currentInclusion) continue;
      if (prevNorm !== nextNorm && normalizedTexts.has(nextNorm)) continue;

      // Enforce essential budget (8,000 chars): demote or refuse promotion if over budget.
      const prevEssentialLen = currentInclusion === "essential" ? item.content.length : 0;
      const candidateEssentialChars =
        essentialChars - prevEssentialLen + (nextInclusion === "essential" ? op.text.length : 0);
      if (nextInclusion === "essential" && candidateEssentialChars > ESSENTIAL_MEMORY_BUDGET_CHARS) {
        nextInclusion = "searchable";
      }

      const subjectKey = subjectKeyOf(op.text);
      const nextVersion = item.version + 1;
      const updatedItem: ContextItem = {
        ...item,
        content: op.text,
        subjectKey,
        inclusion: nextInclusion,
        version: nextVersion,
        updatedAt: now,
      };
      activeById.set(item.id, updatedItem);
      plannedUpdates.set(item.id, {
        id: item.id,
        content: op.text,
        subject_key: subjectKey,
        inclusion: nextInclusion,
        version: nextVersion,
      });
      normalizedTexts.delete(prevNorm);
      normalizedTexts.add(nextNorm);
      essentialChars = essentialChars - prevEssentialLen + (nextInclusion === "essential" ? op.text.length : 0);
      changes.push({
        action: "updated",
        itemId: item.id,
        text: op.text,
        previousText: item.content,
        inclusion: nextInclusion,
      });
    }

    // 3. ADD
    const plannedAdds: (typeof contextItems.$inferInsert)[] = [];
    for (const op of adds) {
      if (activeCount >= MEMORY_ITEM_LIMIT) break;
      if (
        (op.kind === "preference" || op.kind === "lesson" || op.kind === undefined) &&
        snapshot.personRuleBodies?.length &&
        heldByPersonRuleSkill([op.text], snapshot.personRuleBodies)
      ) {
        continue;
      }
      const norm = normalizeForDedupe(op.text);
      if (normalizedTexts.has(norm)) continue;

      let inclusion: "essential" | "searchable" = op.inclusion;
      if (inclusion === "essential" && essentialChars + op.text.length > ESSENTIAL_MEMORY_BUDGET_CHARS) {
        inclusion = "searchable";
      }

      const kind = op.kind ?? "fact";
      // Right Hand DM isolation (ADR 0137): always person-scoped, restricted to that DM channel, never travels.
      const scopeType = snapshot.isRightHand && snapshot.dmPersonId ? "person" : "agent";
      const scopeId = snapshot.isRightHand && snapshot.dmPersonId ? snapshot.dmPersonId : snapshot.agentId;
      const channelIds = snapshot.isRightHand && snapshot.dmPersonId ? [snapshot.channelId] : [];
      // Twins & separate operation (ADR doug-0013, doug-0035): facts/decisions stay in this workspace (`reach: "here"`);
      // preferences/lessons follow craft rules (`reach: null`, still fenced by `separate-operation.ts`).
      const reach: "here" | null = scopeType === "person" || kind === "fact" || kind === "decision" ? "here" : null;

      plannedAdds.push({
        orgId: snapshot.orgId,
        kind,
        scopeType,
        scopeId,
        agentId: snapshot.agentId,
        subjectKey: subjectKeyOf(op.text),
        title: "",
        content: op.text,
        sourceIds: snapshot.sourceIds.slice(-5),
        channelIds,
        trust: snapshot.trust,
        verified: false,
        evidence,
        confidence: 0.75,
        relevance: inclusion === "essential" ? 0.9 : 0.65,
        inclusion,
        userControlled: false,
        reach,
        createdByKind: "job",
        createdById: null,
      });
      normalizedTexts.add(norm);
      activeCount++;
      if (inclusion === "essential") essentialChars += op.text.length;
    }

    // Execute writes in exact phase order (`forget` -> `update` -> `add`) using one bulk statement per phase.
    if (forgetIds.length > 0) {
      const archived = await tdb
        .update(contextItems)
        .set({ status: "archived", updatedAt: now })
        .where(and(eq(contextItems.orgId, snapshot.orgId), inArray(contextItems.id, forgetIds)))
        .returning({ id: contextItems.id });
      for (const row of archived) touchedIds.add(row.id);
    }

    if (plannedUpdates.size > 0) {
      const updated = rowsOf<{ id: string }>(
        await tdb.execute(sql`
          update ${contextItems} as ci
          set
            content = v.content,
            subject_key = v.subject_key,
            inclusion = v.inclusion,
            version = v.version,
            updated_at = ${now.toISOString()}::timestamptz
          from jsonb_to_recordset(${JSON.stringify([...plannedUpdates.values()])}::jsonb) as v(
            id uuid,
            content text,
            subject_key text,
            inclusion text,
            version integer
          )
          where ci.id = v.id and ci.org_id = ${snapshot.orgId}::uuid
          returning ci.id
        `),
      );
      for (const row of updated) touchedIds.add(row.id);
    }

    if (plannedAdds.length > 0) {
      const inserted = await tdb
        .insert(contextItems)
        .values(plannedAdds)
        .returning({ id: contextItems.id, content: contextItems.content, inclusion: contextItems.inclusion });
      for (const row of inserted) {
        touchedIds.add(row.id);
        changes.push({
          action: "added",
          itemId: row.id,
          text: row.content,
          inclusion: row.inclusion === "essential" ? "essential" : "searchable",
        });
      }
    }

    // Re-index every added, updated or archived memory so `search_context` stays in sync.
    if (touchedIds.size > 0) {
      await enqueueBatch(
        tdb,
        [...touchedIds].map((sourceId) => ({
          orgId: snapshot.orgId,
          kind: "search.index",
          payload: { kind: "context_item", sourceId },
        })),
      );
    }

    return { abortedByEpoch: false, changes };
  });
  if (result.changes.length > 0) caches.contextPresence.delete(`${snapshot.orgId}:`);
  return result;
}

/** Increments an agent's memory review epoch so any in-flight review discards its writes. */
export async function bumpMemoryReviewEpoch(db: Database, orgId: string, agentId: string): Promise<void> {
  await db
    .update(agents)
    .set({ memoryReviewEpoch: sql`${agents.memoryReviewEpoch} + 1` })
    .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId)));
}
