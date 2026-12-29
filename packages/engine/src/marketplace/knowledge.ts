import type { Executor, schema } from "@dougbot/db";
import { cutText } from "@dougbot/tokens/text";
import { type ContextItem, insertContextItem, looksLikeSecret } from "../context/items";
import type { MarketplaceKnowledgeItem } from "./types";

export const ALLOWED_KNOWLEDGE_KINDS = new Set<MarketplaceKnowledgeItem["kind"]>([
  "rule",
  "lesson",
  "fact",
  "preference",
  "note",
]);

export function importableKnowledge(items: MarketplaceKnowledgeItem[]) {
  return items.filter(
    (item) =>
      ALLOWED_KNOWLEDGE_KINDS.has(item.kind) &&
      item.content.trim().length > 0 &&
      !looksLikeSecret(`${item.title}\n${item.content}`),
  );
}

export async function insertKnowledge(
  tx: Executor,
  items: MarketplaceKnowledgeItem[],
  source: Pick<schema.AgentMarketplaceStamp, "itemKey" | "source">,
  { orgId, agentId, actorId, nowIso }: { orgId: string; agentId: string; actorId: string | null; nowIso: string },
) {
  const rows: ContextItem[] = [];
  for (const item of items) {
    // Runs can read job-created lessons. Imported rules must never count as a person’s approval.
    rows.push(
      await insertContextItem(tx, {
        orgId,
        kind: item.kind === "rule" ? "lesson" : item.kind,
        scopeType: "agent",
        scopeId: agentId,
        agentId,
        subject: item.title.trim() || cutText(item.content, 120),
        title: item.title,
        content: item.content,
        pinned: item.pinned ?? false,
        trust: "high",
        evidence: [{ type: "app", ref: source.itemKey, at: nowIso }],
        confidence: source.source === "builtin" ? 0.95 : 0.85,
        createdByKind: "job",
        createdById: actorId,
      }),
    );
  }
  return rows;
}
