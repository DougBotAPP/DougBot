import type { TFunction } from "i18next";
import type { ToolDef, ToolKey } from "../chats/all-tools";

/**
 * Ferramentas' order (the mockup's first: Tarefas, Rotinas, Arquivos, Agenda, WhatsApp, Mídia, Time),
 * then every other tool the person has here in the sheet's order. Revisão and Portal are places of the bar and Buscar
 * is the field beside each title, so they aren't tiles. Pure, so it is unit-tested.
 */
export const TOOLS_FIRST: readonly ToolKey[] = [
  "issues",
  "routines",
  "drive",
  "calendar",
  "whatsapp",
  "media",
  "studio",
  "team",
];

const NOT_TILES: ReadonlySet<ToolKey> = new Set(["review", "portal", "search"]);

/**
 * Out of the lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26, §3): Propostas (a notification),
 * Quadros (the portal covers them) and Wiki (Memória's notes). Their addresses still open them.
 */
export const LAB_OUT: ReadonlySet<ToolKey> = new Set(["proposals", "kanban", "wiki"]);

export function toolTiles<T extends ToolDef>(available: readonly T[], lab = false): T[] {
  const tiles = available.filter((t) => !NOT_TILES.has(t.key) && !(lab && LAB_OUT.has(t.key)));
  const rank = (key: ToolKey) => {
    const i = TOOLS_FIRST.indexOf(key);
    return i === -1 ? TOOLS_FIRST.length : i;
  };
  // A stable sort: the rest keeps the sheet's order.
  return tiles
    .map((t, i) => ({ t, i }))
    .sort((a, b) => rank(a.t.key) - rank(b.t.key) || a.i - b.i)
    .map(({ t }) => t);
}

/** What the tiles know now, from the pages' own reads (null: not loaded). */
export interface ToolFacts {
  /** Tasks in progress. */
  doing: number | null;
  /** Routines that run by themselves (active or running now). */
  automatic: number | null;
  agents: number | null;
  people: number | null;
  /** What today's agenda holds (events, routine runs, reminders, deadlines). */
  today?: number | null;
}

/**
 * A tile's live line (the mockups' Ferramentas: "4 fazendo agora", "6 automáticas", "4 conversas novas", "6 agentes · 5
 * pessoas"), or null for its fixed line: a number of none, or not known yet, says nothing. Pure, so it is unit-tested.
 */
export function toolLiveLine(t: TFunction, tool: Pick<ToolDef, "key"> & { count?: number }, f: ToolFacts) {
  switch (tool.key) {
    case "studio":
      return "Sonetol Plus";
    case "issues":
      return f.doing ? t("mobile.vidro.toolLive.issues", { count: f.doing }) : null;
    case "routines":
      return !f.automatic
        ? null
        : f.automatic === 1
          ? t("mobile.vidro.toolLive.routinesOne")
          : t("mobile.vidro.toolLive.routines", { count: f.automatic });
    case "whatsapp":
      return !tool.count
        ? null
        : tool.count === 1
          ? t("mobile.vidro.toolLive.whatsappOne")
          : t("mobile.vidro.toolLive.whatsapp", { count: tool.count });
    case "team":
      return f.agents && f.people && f.agents > 1 && f.people > 1
        ? t("mobile.vidro.toolLive.team", { agents: f.agents, people: f.people })
        : null;
    case "calendar":
      return f.today ? t("mobile.vidro.toolLive.calendar", { count: f.today }) : null;
    default:
      return null;
  }
}
