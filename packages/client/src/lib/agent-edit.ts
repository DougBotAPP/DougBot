import { diffBounds, diffLines } from "@dougbot/ui/diff";
import type { BrainKind, Run } from "../api/types";
import type { AgentSection, AgentTab } from "./agent-tabs";
import type { EditorsValue } from "./audience";
import { readBudget } from "./new-agent";

/*
 * The agent page: one draft over
 * everything that can be edited, one save bar. These are the rules that
 * don't need the agent's look; the draft itself (`Saved`, `Edits`) lives with
 * each platform, which knows the look's types.
 */

export * from "./agent-tabs";

/*
 * A personal workspace's agent page (ADR 0159 §3): the same page, simpler. Its bar keeps what one person uses
 * (Overview, Instructions, Memory, the apps it can use, its name and look) and an Advanced tab holds the rest: who owns
 * it and talks to it, its conversations, computer, brakes and danger zone, its built-in areas, databases, skills and
 * rules, with Activity, Files and Usage a click away. Every tab and section keeps its address.
 */

/** The bar in a personal workspace; Activity, Files or Usage join it while open. */
export const PERSONAL_AGENT_TABS = ["overview", "instructions", "memory", "access", "settings", "advanced"] as const;

/** Configurações' sections that a personal workspace shows in Advanced. */
export const ADVANCED_SECTIONS: readonly AgentSection[] = ["owner", "editors", "channels", "computer", "danger"];

/** The tab that shows for an address: a personal workspace's advanced sections in Advanced; a team's has no Advanced. */
export function shownAgentTab(tab: AgentTab, sec: AgentSection | undefined, personal: boolean): AgentTab {
  if (!personal) return tab === "advanced" ? "settings" : tab;
  return tab === "settings" && sec && ADVANCED_SECTIONS.includes(sec) ? "advanced" : tab;
}

/** "Quem pensa": the brain and its model (null = the brain's default). */
export interface BrainChoice {
  brain: BrainKind;
  model: string | null;
}
export const sameBrain = (a: BrainChoice, b: BrainChoice) =>
  a.brain === b.brain && (a.brain === "model" || a.model === b.model);

/** Order is immaterial, but multiplicity and every character in an ID matter. */
export function sameList(a: readonly string[], b: readonly string[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  for (const id of a) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const id of b) {
    const n = counts.get(id);
    if (!n) return false;
    counts.set(id, n - 1);
  }
  return true;
}
const sameSet = (a: readonly string[], b: readonly string[]) => {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((id) => y.has(id));
};
/** The people and roles a "Quem pode editar" choice names: none under "owner". */
const editorIds = (e: EditorsValue) => (e.mode === "people" ? e : { userIds: [], roleIds: [] });
/**
 * Whether two "Quem pode editar" choices name the same people and roles, as sets: "Também algumas pessoas ou cargos"
 * with nobody picked names nobody, as "owner" does.
 */
export const sameEditors = (a: EditorsValue, b: EditorsValue) => {
  const x = editorIds(a);
  const y = editorIds(b);
  return sameSet(x.userIds, y.userIds) && sameSet(x.roleIds, y.roleIds);
};

/** The budget typed, as the API takes it (null = the default); undefined when it isn't a valid amount. */
export const budgetValue = (text: string): number | null | undefined => {
  const b = readBudget(text);
  return b.invalid ? undefined : b.amount;
};

/** Lines added and removed between two texts (the instructions' "2 linhas novas, 1 removida"). */
export function lineChanges(before: string, after: string) {
  if (before === after) return { added: 0, removed: 0 };
  const a = before.split("\n");
  const b = after.split("\n");
  const { start, endA, endB } = diffBounds(a, b);
  const n = endA - start;
  const m = endB - start;
  // Each step consumes an old line or adds a new one, and consumes a new line or removes an old one.
  const steps = n && m ? diffLines(a.slice(start, endA), b.slice(start, endB)).length : n + m;
  return { added: steps - n, removed: steps - m };
}

/** The new channel list (PUT replaces it): keeps DMs, private channels and auto-reply; adds and removes. */
export function channelsAfter(
  current: { id: string; autoReply: boolean }[],
  saved: string[],
  wanted: string[],
): { channelId: string; autoReply?: boolean }[] {
  const removed = new Set(saved.filter((id) => !wanted.includes(id)));
  const kept = current.filter((c) => !removed.has(c.id)).map((c) => ({ channelId: c.id, autoReply: c.autoReply }));
  const have = new Set(kept.map((c) => c.channelId));
  return [...kept, ...wanted.filter((id) => !have.has(id)).map((channelId) => ({ channelId }))];
}

/* ---------- Atividade ---------- */

export type RunFilter = "all" | "failed" | "waiting" | "routines";

/**
 * A run started by one of the agent's routines: the server says so (`routine`); older servers only by its text,
 * which starts with the routine's prompt (after `@handle` in a channel).
 */
export function isRoutineRun(run: Pick<Run, "what" | "routine">, prompts: string[], handle: string) {
  if (run.routine) return true;
  const text = run.what.trim().replace(new RegExp(`^@${handle}\\s+`, "i"), "");
  return prompts.some((p) => {
    const head = p.trim().slice(0, 80);
    return head.length > 0 && text.startsWith(head);
  });
}

export function runMatches(
  run: Run,
  filter: RunFilter,
  query: string,
  extra: { where: string; routine: boolean },
): boolean {
  if (filter === "failed" && run.status !== "failed") return false;
  if (filter === "waiting" && run.status !== "waiting_approval" && run.status !== "waiting_input") return false;
  if (filter === "routines" && !extra.routine) return false;
  const q = query.trim().toLowerCase();
  return !q || `${run.what} ${extra.where}`.toLowerCase().includes(q);
}

/** Runs grouped by calendar day (newest first, as the API sends them). */
export function groupByDay<T extends { createdAt: string }>(runs: T[]): { day: string; runs: T[] }[] {
  const out: { day: string; runs: T[] }[] = [];
  for (const r of runs) {
    const d = new Date(r.createdAt);
    const day = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const last = out[out.length - 1];
    if (last && last.day === day) last.runs.push(r);
    else out.push({ day, runs: [r] });
  }
  return out;
}

/** Runs since the first day of this month (local time). */
export const thisMonth = (iso: string, now = new Date()) => {
  const d = new Date(iso);
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
};
