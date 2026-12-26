import type { Agent, Memory } from "@dougbot/client";
import { displayCase } from "../shared/logic";

export { displayCase };

/** How many rows each list under the sky shows. */
export const LIST_COUNT = 5;

const memoryHaystackCache = new WeakMap<Memory, { summary: string | null | undefined; text: string; hay: string }>();
const memoryListCache = new WeakMap<
  readonly Memory[],
  { len: number; first: Memory | undefined; last: Memory | undefined; haystacks: string[] }
>();

function memoryHaystack(m: Memory): string {
  const cached = memoryHaystackCache.get(m);
  if (cached && cached.summary === m.summary && cached.text === m.text) return cached.hay;
  const hay = `${m.summary ?? ""} ${m.text}`.toLowerCase();
  memoryHaystackCache.set(m, { summary: m.summary, text: m.text, hay });
  return hay;
}

const DISPLAY_CASE_CACHE_MAX = 256;
const displayCaseCache = new Map<string, string>();

function cachedDisplayCase(name: string): string {
  let out = displayCaseCache.get(name);
  if (out === undefined) {
    if (displayCaseCache.size >= DISPLAY_CASE_CACHE_MAX) {
      const oldest = displayCaseCache.keys().next().value;
      if (oldest !== undefined) displayCaseCache.delete(oldest);
    }
    out = displayCase(name);
    displayCaseCache.set(name, out);
  }
  return out;
}

/** The filter "Tudo" and one per agent that knows something, the one who knows most first, in display case. */
export function agentFilters(memories: Memory[], agents: Pick<Agent, "id" | "name">[], all: string) {
  const count = new Map<string, number>();
  for (let i = 0; i < memories.length; i++) {
    const id = (memories[i] as Memory).agentId;
    count.set(id, (count.get(id) ?? 0) + 1);
  }
  const each: { key: string; label: string; count: number }[] = [];
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i] as Pick<Agent, "id" | "name">;
    const n = count.get(a.id);
    if (n !== undefined) each.push({ key: a.id, label: cachedDisplayCase(a.name), count: n });
  }
  each.sort((a, b) => b.count - a.count);
  return [{ key: "all", label: all }, ...each];
}

export const inAgent = (memories: Memory[], agent: string) =>
  agent === "all" ? memories : memories.filter((m) => m.agentId === agent);

/** "Aprenderam agora há pouco": the newest. */
export function justLearned(memories: Memory[]): Memory[] {
  const top: Memory[] = [];
  for (let i = 0; i < memories.length; i++) {
    const m = memories[i] as Memory;
    const len = top.length;
    if (len === LIST_COUNT && m.updatedAt <= (top[len - 1] as Memory).updatedAt) continue;
    let pos = len < LIST_COUNT ? len : LIST_COUNT - 1;
    while (pos > 0 && m.updatedAt > (top[pos - 1] as Memory).updatedAt) {
      top[pos] = top[pos - 1] as Memory;
      pos--;
    }
    top[pos] = m;
  }
  return top;
}

/** "Mais usadas": what was used, most first. */
export function mostUsed(memories: Memory[]): Memory[] {
  const top: Memory[] = [];
  for (let i = 0; i < memories.length; i++) {
    const m = memories[i] as Memory;
    if (m.uses <= 0) continue;
    const len = top.length;
    if (len === LIST_COUNT && m.uses <= (top[len - 1] as Memory).uses) continue;
    let pos = len < LIST_COUNT ? len : LIST_COUNT - 1;
    while (pos > 0 && m.uses > (top[pos - 1] as Memory).uses) {
      top[pos] = top[pos - 1] as Memory;
      pos--;
    }
    top[pos] = m;
  }
  return top;
}

export function searchMemories(memories: Memory[], q: string) {
  const needle = q.trim().toLowerCase();
  if (!needle) return [...memories];
  const len = memories.length;
  let entry = memoryListCache.get(memories);
  if (!entry || entry.len !== len || entry.first !== memories[0] || entry.last !== memories[len - 1]) {
    const haystacks = new Array<string>(len);
    for (let i = 0; i < len; i++) haystacks[i] = memoryHaystack(memories[i] as Memory);
    entry = { len, first: memories[0], last: memories[len - 1], haystacks };
    memoryListCache.set(memories, entry);
  }
  const { haystacks } = entry;
  const out: Memory[] = [];
  for (let i = 0; i < len; i++) {
    if ((haystacks[i] as string).includes(needle)) out.push(memories[i] as Memory);
  }
  return out;
}
