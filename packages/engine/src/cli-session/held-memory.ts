import { createHash } from "node:crypto";
import { and, arrayContained, type Executor, eq, gt, inArray, isNull, or, schema, sql } from "@dougbot/db";
import { looksLikeSecret } from "../context/items";

/**
 * The agent's memory, line by line, as a CLI session holds it (docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-12-24). The whole block went again into every open conversation each time the agent learned one thing: in two
 * weeks of production one turn in five carried it, some 2,000 tokens each. A resumed session is told the new lines and
 * what is no longer true; what it saved itself, a moment ago, it already knows.
 */

/** An item as the essential memory writes it. */
export interface MemoryLine {
  id: string;
  line: string;
}

/** What the session holds, by the item's id: a hash of the line it read, and the words that name it. */
export type HeldMemory = Record<string, { hash: string; name: string }>;

const NAME_CHARS = 80;

export const memoryHash = (line: string) => createHash("sha256").update(line).digest("hex").slice(0, 16);

export const memoryLineOf = (r: { title: string; content: string }): string | null => {
  const text = r.content.replace(/\s+/g, " ").trim();
  return text && !looksLikeSecret(`${r.title} ${text}`) ? `- ${r.title ? `${r.title.trim()}: ` : ""}${text}` : null;
};

const heldAs = (line: string) => ({ hash: memoryHash(line), name: line.slice(2, 2 + NAME_CHARS) });

/** The items whose line is in a text the session reads. */
export const heldIn = (lines: readonly MemoryLine[], text: string): HeldMemory =>
  Object.fromEntries(lines.filter((l) => text.includes(l.line)).map((l) => [l.id, heldAs(l.line)]));

/**
 * What to tell a session that holds `held`: the essential lines it doesn't have, the ones it holds whose words changed
 * (`current`: each held item still true, wherever it is kept now) and the ones no longer true. "" when nothing did.
 */
export function memoryNews(
  held: HeldMemory,
  essential: readonly MemoryLine[],
  current: ReadonlyMap<string, string>,
): { text: string; held: HeldMemory } {
  const after: HeldMemory = { ...held };
  const fresh: string[] = [];
  const gone: string[] = [];
  const tell = (id: string, line: string) => {
    if (after[id]?.hash === memoryHash(line)) return;
    after[id] = heldAs(line);
    fresh.push(line);
  };
  for (const l of essential) tell(l.id, l.line);
  const listed = new Set(essential.map((l) => l.id));
  for (const [id, item] of Object.entries(held)) {
    if (listed.has(id)) continue;
    const line = current.get(id);
    if (line) tell(id, line);
    else {
      gone.push(`- ${item.name}`);
      delete after[id];
    }
  }
  const text = [
    ...(fresh.length > 0
      ? [
          `# New in your memory (essential)\nYour other memory stands. A line here replaces what you had on the same subject.\n${fresh.join("\n")}`,
        ]
      : []),
    ...(gone.length > 0 ? [`# No longer in your memory\nDon't go by these any more:\n${gone.join("\n")}`] : []),
  ].join("\n\n");
  return { text, held: after };
}

type MemoryReader = { orgId: string; agentId: string; channelId: string };

/** Reading an update to a held item requires the same audience as reading it for the first time. */
export function sessionMemorySql(where: MemoryReader) {
  const { contextItems } = schema;
  return and(
    eq(contextItems.orgId, where.orgId),
    eq(contextItems.status, "active"),
    eq(contextItems.disputed, false),
    // Low-trust evidence is quoted as external data by recall. Never present it as a standing fact.
    eq(contextItems.trust, "high"),
    isNull(contextItems.supersededBy),
    or(
      eq(contextItems.agentId, where.agentId),
      and(isNull(contextItems.agentId), eq(contextItems.scopeType, "agent"), eq(contextItems.scopeId, where.agentId)),
    ),
    sql`${contextItems.scopeType} <> 'person'`,
    sql`${contextItems.kind} in ('fact', 'decision', 'preference', 'rule', 'note')`,
    // The persistent block can establish access to this channel alone.
    // Mixed sources go through recall, which checks every source channel.
    arrayContained(contextItems.channelIds, [where.channelId]),
  );
}

/** Read only the items outside this turn's essential block, including earlier saves and items displaced by its budget. */
export async function currentMemoryLines(
  db: Executor,
  where: MemoryReader,
  ids: readonly string[],
  essential: readonly MemoryLine[],
) {
  const { contextItems } = schema;
  const out = new Map(essential.map(({ id, line }) => [id, line]));
  const missing = [...new Set(ids)].filter((id) => !out.has(id));
  if (missing.length === 0) return out;
  const rows = await db
    .select({ id: contextItems.id, title: contextItems.title, content: contextItems.content })
    .from(contextItems)
    .where(and(sessionMemorySql(where), inArray(contextItems.id, missing)));
  for (const r of rows) {
    const line = memoryLineOf(r);
    if (line) out.set(r.id, line);
  }
  return out;
}

/**
 * What the agent saved in this conversation since `since`, read from its receipts: the words are in the session's own
 * call. An item someone changed after that isn't among them.
 */
export async function savedHere(
  db: Executor,
  where: { orgId: string; agentId: string; channelId: string; conversation: string },
  since: Date,
): Promise<string[]> {
  const { agentActions, agentRuns, contextItems } = schema;
  const rows = await db
    .select({ id: contextItems.id })
    .from(agentActions)
    .innerJoin(agentRuns, and(eq(agentRuns.id, agentActions.runId), eq(agentRuns.orgId, agentActions.orgId)))
    .innerJoin(
      contextItems,
      and(
        eq(contextItems.orgId, agentActions.orgId),
        sql`${contextItems.id} = (case when ${agentActions.targetId} ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then ${agentActions.targetId}::uuid end)`,
      ),
    )
    .where(
      and(
        eq(agentActions.orgId, where.orgId),
        eq(agentActions.agentId, where.agentId),
        eq(agentActions.kind, "memory.saved"),
        gt(agentActions.createdAt, since),
        isNull(agentActions.undoneAt),
        sql`${contextItems.updatedAt} <= ${agentActions.createdAt}`,
        eq(agentRuns.channelId, where.channelId),
        eq(agentRuns.threadRootId, where.conversation),
      ),
    );
  return rows.map((r) => r.id);
}

/** Marks `ids` as held in the words they have now. */
export function holding(held: HeldMemory, ids: readonly string[], current: ReadonlyMap<string, string>): HeldMemory {
  const after = { ...held };
  for (const id of ids) {
    const line = current.get(id);
    if (line) after[id] = heldAs(line);
  }
  return after;
}
