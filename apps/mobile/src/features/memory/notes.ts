import type { Memory, WikiPageSummary } from "@dougbot/client";
import { collator } from "@/lib/intl-cache";

/**
 * Memória's notes (the lab's notes page): the wiki's pages by title, and one note per agent that has memories in
 * force, by name; a search keeps what holds its words (a page by title or folder, an agent's by name or a memory).
 * Pure, so it is unit-tested.
 */
export function memoryNotes(
  pages: readonly WikiPageSummary[],
  memories: readonly Pick<Memory, "agentId" | "archived" | "text">[],
  nameOf: (agentId: string) => string,
  query: string,
): {
  pages: WikiPageSummary[];
  agents: { agentId: string; name: string; count: number; preview: string }[];
} {
  const q = query.trim().toLocaleLowerCase();
  const cmp = collator();
  const byAgent = new Map<string, { name: string; count: number; first: string; matched: boolean }>();
  for (const m of memories) {
    if (m.archived) continue;
    let entry = byAgent.get(m.agentId);
    if (!entry) {
      const name = nameOf(m.agentId);
      const matched =
        !q || (Boolean(name) && (name.toLocaleLowerCase().includes(q) || m.text.toLocaleLowerCase().includes(q)));
      entry = { name, count: 1, first: m.text, matched };
      byAgent.set(m.agentId, entry);
    } else {
      entry.count++;
      if (entry.name && !entry.matched && m.text.toLocaleLowerCase().includes(q)) entry.matched = true;
    }
  }
  const agents: { agentId: string; name: string; count: number; preview: string }[] = [];
  for (const [agentId, a] of byAgent) {
    if (!a.name || !a.matched) continue;
    agents.push({
      agentId,
      name: a.name,
      count: a.count,
      preview: a.first.replace(/\s+/g, " ").slice(0, 90),
    });
  }
  agents.sort((a, b) => cmp.compare(a.name, b.name));
  const filteredPages = !q
    ? [...pages]
    : pages.filter((p) => p.title.toLocaleLowerCase().includes(q) || (p.folder ?? "").toLocaleLowerCase().includes(q));
  filteredPages.sort((a, b) => cmp.compare(a.title, b.title));
  return { pages: filteredPages, agents };
}
