import { and, type Database, eq, schema, sql } from "@dougbot/db";
import { getAgent } from "../agents";
import { isPlaybook } from "../audience";
import { requireChannelAccess } from "../channels";
import { sha256 } from "../crypto";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import type { Judge } from "../judge";
import { getMessage } from "../messages";
import { type ContextItem, checkContent, checkPermissionText, itemWords, listContextItems, memoryReach } from "./items";
import type { Proposal } from "./proposals";

const { contextItems, contextProposals } = schema;
type Citation = { orgId: string; messageId: string; memoryId: string };

/** A change of audience matters as much as a change of wording, even if the id stayed the same. */
function revision(i: ContextItem) {
  return sha256(JSON.stringify([i.id, i.content, i.agentId, i.scopeType, i.scopeId, i.channelIds, i.reach]));
}

function editable(i: ContextItem) {
  return (
    i.status === "active" &&
    !i.supersededBy &&
    !isPlaybook(i) &&
    !i.strategy &&
    !itemWords(i).how &&
    i.content.length <= 8000 &&
    ["fact", "decision", "preference", "lesson", "note"].includes(i.kind)
  );
}

export function correctionCurrent(p: Proposal, item?: ContextItem) {
  return !!item && editable(item) && revision(item) === p.baseHash;
}

async function citedItem(db: Database, actorId: string, { orgId, messageId, memoryId }: Citation) {
  const m = await getMessage(db, orgId, messageId);
  if (!m || m.deletedAt || m.authorType !== "agent" || !m.agentRunId) throw new NotFoundError("Answer not found");
  await requireChannelAccess(db, actorId, orgId, m.channelId);
  const claims = m.meta.origins;
  if (
    !Array.isArray(claims) ||
    !claims.some(
      (c) =>
        c?.origin?.kind === "memory" &&
        c.origin.id === memoryId &&
        typeof c.text === "string" &&
        m.body.includes(c.text),
    )
  )
    throw new NotFoundError("Source not found");
  const [item] = await listContextItems(db, actorId, orgId, { ids: [memoryId], includeArchived: true });
  if (!item) throw new NotFoundError("Source not found");
  return item;
}

async function pendingText(db: Database, actorId: string, item: ContextItem) {
  const [row] = await db
    .select({ text: contextProposals.proposedText })
    .from(contextProposals)
    .where(
      and(
        eq(contextProposals.orgId, item.orgId),
        eq(contextProposals.target, "memory"),
        eq(contextProposals.status, "pending"),
        eq(contextProposals.requestedByUserId, actorId),
        eq(contextProposals.baseHash, revision(item)),
        sql`${item.id} = ANY(${contextProposals.itemIds})`,
      ),
    )
    .limit(1);
  return row?.text ?? null;
}

export async function memorySource(db: Database, actorId: string, citation: Citation) {
  const item = await citedItem(db, actorId, citation);
  const current = item.status === "active" && !item.supersededBy;
  const [agent, pending] = await Promise.all([
    item.agentId ? getAgent(db, item.orgId, item.agentId) : Promise.resolve(null),
    current ? pendingText(db, actorId, item) : Promise.resolve(null),
  ]);
  return {
    text: itemWords(item).text,
    agent: agent?.name ?? null,
    personal: item.scopeType === "person",
    restricted: item.channelIds.length > 0,
    copies: !!agent && memoryReach(item) === "all",
    current,
    base: editable(item) && (!item.agentId || (agent && !agent.archivedAt)) ? revision(item) : null,
    pending,
  };
}

export async function lockMemory(db: Database, orgId: string, id: string) {
  await db
    .select({ id: contextItems.id })
    .from(contextItems)
    .where(and(eq(contextItems.orgId, orgId), eq(contextItems.id, id)))
    .for("update");
}

/** Lock the version for duplicate submissions and check access again after the judge returns. */
export async function insertCorrection(
  db: Database,
  actorId: string,
  citation: Citation,
  input: { base: string; text: string },
  judge?: Judge,
) {
  const { orgId, memoryId } = citation;
  const text = input.text.trim();
  const item = await citedItem(db, actorId, citation);
  if (!editable(item) || revision(item) !== input.base) throw new ConflictError("Memory changed");
  if (!text || text.length > 8000 || text === item.content.trim()) throw new ValidationError("Enter a correction");
  checkContent(text);
  await checkPermissionText(judge, orgId, text);
  return db.transaction(async (tx) => {
    const as = tx as unknown as Database;
    await lockMemory(as, orgId, memoryId);
    const source = await memorySource(as, actorId, citation);
    if (source.base !== input.base) throw new ConflictError("Memory changed");
    if (source.pending) throw new ConflictError("A correction is already pending");
    const [row] = await tx
      .insert(contextProposals)
      .values({
        orgId,
        target: "memory",
        agentId: item.agentId,
        requestedByUserId: actorId,
        askedAt: new Date(),
        itemIds: [memoryId],
        proposedText: text,
        baseHash: input.base,
        rationale: "",
        // A replacement, not a merge. Keep the two versions even for line reorders and repeated lines.
        diff: `-${item.content.replaceAll("\n", "\n-")}\n+${text.replaceAll("\n", "\n+")}`,
      })
      .returning();
    if (!row) throw new ConflictError("Correction not saved");
    return row;
  });
}
