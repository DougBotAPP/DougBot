import type { ToolDef, ToolKey } from "../chats/all-tools";

/**
 * Ferramentas' order (the mockup's eight first: Tarefas, Rotinas, Arquivos, Agenda, WhatsApp, Painéis, Mídia, Time),
 * then every other tool the person has here in the sheet's order. Revisão and Portal are places of the bar and Buscar
 * is the field beside each title, so they aren't tiles. Pure, so it is unit-tested.
 */
export const TOOLS_FIRST: readonly ToolKey[] = [
  "issues",
  "routines",
  "drive",
  "calendar",
  "whatsapp",
  "dashboards",
  "media",
  "team",
];

const NOT_TILES: ReadonlySet<ToolKey> = new Set(["review", "portal", "search"]);

export function toolTiles<T extends ToolDef>(available: readonly T[]): T[] {
  const tiles = available.filter((t) => !NOT_TILES.has(t.key));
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
