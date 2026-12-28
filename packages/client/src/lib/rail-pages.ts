/*
 * The rail of pages beside the conversations (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-08): one bar for
 * everyone, Modo técnico or not, each person choosing which pages stay on it and in what order (`SidebarView.rail`); the
 * rest wait under "…". Início always leads. Pure, for every app that draws the rail.
 */

/** Every page the rail knows, in the default order: the bar's first, then "…"'s. */
export const RAIL_PAGES = [
  "home",
  "review",
  "portal",
  "issues",
  "dev",
  "whatsapp",
  "marketplace",
  "apps",
  "widgets",
  "drive",
  "team",
  "routines",
  "memory",
  "usage",
  "calendar",
  "meetings",
  "localApps",
  "media",
  "studio",
] as const;
export type RailPage = (typeof RAIL_PAGES)[number];

/** On the bar for someone who never chose (the owner, 27 November 2026: Tarefas, WhatsApp and Apps on it). */
export const RAIL_DEFAULT: readonly RailPage[] = [
  "home",
  "review",
  "portal",
  "issues",
  "whatsapp",
  "marketplace",
  "apps",
  "widgets",
];

const RAIL_DEFAULT_TECHNICAL: readonly RailPage[] = [
  "home",
  "review",
  "portal",
  "issues",
  "dev",
  "whatsapp",
  "marketplace",
  "apps",
  "widgets",
];

/**
 * The default for this person: DEV (docs/adr/doug-0217-dev-area.md) is everyone's, under "…", and stands on the bar,
 * after Tarefas, for who has Modo técnico on.
 */
export const railDefault = (technical: boolean): readonly RailPage[] =>
  technical ? RAIL_DEFAULT_TECHNICAL : RAIL_DEFAULT;

/** The page that is always on the bar, first. */
export const RAIL_FIXED: RailPage = "home";

/**
 * The pages here (`available`, those this workspace and person have, in `RAIL_PAGES`' order) split into the bar, in
 * the person's order, and "…", in the default's. A saved page that isn't here (WhatsApp without a number) waits
 * hidden, and comes back where it was when it is.
 */
export function railSplit<T extends { id: string }>(
  available: readonly T[],
  saved: readonly string[] | null | undefined,
  byDefault: readonly string[] = RAIL_DEFAULT,
): { bar: T[]; more: T[] } {
  const chosen = saved ?? byDefault;
  const byId = new Map<string, T>();
  for (let i = 0; i < available.length; i++) {
    const p = available[i] as T;
    byId.set(p.id, p);
  }
  const bar: T[] = [];
  const inBar = new Set<T>();
  const fixed = byId.get(RAIL_FIXED);
  if (fixed) {
    bar.push(fixed);
    inBar.add(fixed);
  }
  for (let i = 0; i < chosen.length; i++) {
    const id = chosen[i] as string;
    if (id === RAIL_FIXED) continue;
    const item = byId.get(id);
    if (item && !inBar.has(item)) {
      bar.push(item);
      inBar.add(item);
    }
  }
  const more: T[] = [];
  for (let i = 0; i < available.length; i++) {
    const p = available[i] as T;
    if (!inBar.has(p)) more.push(p);
  }
  return { bar, more };
}

/** What is saved now: the person's choice, or the default written out (so a first change starts from it). */
const current = (saved: readonly string[] | null | undefined, byDefault: readonly string[]): string[] =>
  (saved ?? byDefault).filter((id) => id !== RAIL_FIXED);

/** `id` put on the bar (at its end) or taken off it; Início never moves. */
export function withRailPage(
  saved: readonly string[] | null | undefined,
  id: string,
  on: boolean,
  byDefault: readonly string[] = RAIL_DEFAULT,
): string[] {
  const now = current(saved, byDefault);
  if (id === RAIL_FIXED) return now;
  const without = now.filter((x) => x !== id);
  return on ? [...without, id] : without;
}

/**
 * `id` one place up (-1) or down (+1) among the bar's pages `shown` (the ones here, in order): past its neighbour
 * there, wherever pages that aren't here sit between them. The same order at an end.
 */
export function moveRailPage(
  saved: readonly string[] | null | undefined,
  shown: readonly string[],
  id: string,
  by: -1 | 1,
  byDefault: readonly string[] = RAIL_DEFAULT,
): string[] {
  const now = current(saved, byDefault);
  const visible = shown.filter((x) => x !== RAIL_FIXED);
  const target = visible[visible.indexOf(id) + by];
  if (!target || !now.includes(id) || !now.includes(target)) return now;
  const rest = now.filter((x) => x !== id);
  rest.splice(rest.indexOf(target) + (by > 0 ? 1 : 0), 0, id);
  return rest;
}
