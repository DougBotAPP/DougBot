import type { SidebarFolder } from "@dougbot/client";
import {
  byFolder,
  byKind,
  bySector,
  type ConversationKind,
  folderPart,
  inPartOrder,
  LIST_GROUPINGS,
  type ListGrouping,
  type Sector,
  sectorOfTab,
  sectorPart,
} from "@dougbot/client/lib/lab-list";
import type { LabRow } from "./lab-list";
import type { ConversationRow } from "./logic";

export { folderPart, sectorPart };

/*
 * The team's sectors in Conversas (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-09), the web's on the phone: a
 * sector (an agent group, ADR 0083) the person sees an agent of is a chip after Todas and Não lidas, its agents alone;
 * on Todas, under the Doug and the pinned rows, each sector is a part that opens and closes, then "Outras conversas".
 * The rules themselves are the web's (`@dougbot/client/lib/lab-list`); what is here is how the phone keeps a part open
 * or closed, and what a closed part says. Pure, so it is unit-tested.
 */

/** A team with more agents than this starts with its parts closed, as the web's. */
export const PARTS_OPEN_UP_TO = 12;

/** The part that holds every conversation in no sector ("Outras conversas"). */
export const REST_PART = "lab:rest";

/** Whether a part is open by default: open while the team is small. */
export const partsOpenByDefault = (agents: number) => agents <= PARTS_OPEN_UP_TO;

/**
 * Whether a part is open, from what the person did (`stored`, `STORED.sectorParts`): closed by them (`<id>`), opened
 * by them where it starts closed (`+<id>`), else `byDefault`. The web's rule (`useSidebarSections`).
 */
export function partOpen(stored: readonly string[], id: string, byDefault: boolean): boolean {
  if (stored.includes(id)) return false;
  return stored.includes(`+${id}`) || byDefault;
}

/** A part opened or closed by a tap. */
export function togglePart(stored: readonly string[], id: string, byDefault: boolean): string[] {
  const open = partOpen(stored, id, byDefault);
  const rest = stored.filter((k) => k !== id && k !== `+${id}`);
  if (open) return [...rest, id];
  return byDefault ? rest : [...rest, `+${id}`];
}

/** "Recolher todos" (`open` false) or "Expandir todos" (true): every part said, whatever its default. */
export function setAllParts(stored: readonly string[], ids: readonly string[], open: boolean): string[] {
  const drop = new Set<string>();
  for (const id of ids) {
    drop.add(id);
    drop.add(`+${id}`);
  }
  const rest = stored.filter((k) => !drop.has(k));
  return [...rest, ...ids.map((id) => (open ? `+${id}` : id))];
}

/**
 * The sectors with an agent the list shows, in the workspace's order: a sector of nobody the person sees has no chip
 * and no part. `rows` are the list's conversations (`useLabSource`).
 */
export function sectorsShown<S extends Sector>(sectors: readonly S[], rows: readonly ConversationRow[]): S[] {
  if (sectors.length === 0 || rows.length === 0) return [];
  const agents = new Set<string>();
  for (const r of rows) {
    if (r.kind === "dm" && r.with.type === "agent") agents.add(r.with.id);
  }
  if (agents.size === 0) return [];
  return sectors.filter((s) => s.agentIds.some((id) => agents.has(id)));
}

/** The sector a chip stands for, among the ones shown; null for Todas, Não lidas, a category, or a sector gone. */
export function openSectorOf<S extends Sector>(tab: string | null, sectors: readonly S[]): S | null {
  const id = tab ? sectorOfTab(tab) : null;
  return id ? (sectors.find((s) => s.id === id) ?? null) : null;
}

/**
 * Todas in parts: each sector with its rows (newest first, as they came), then the rest. Null where the list stays one
 * list: no sector has a row in it.
 */
export function labParts<S extends Sector>(
  rows: readonly LabRow[],
  sectors: readonly S[],
): { sectors: { sector: S; rows: LabRow[] }[]; rest: LabRow[] } | null {
  const grouped = bySector(rows, sectors);
  return grouped.sectors.length > 0 ? grouped : null;
}

/** What a closed part's head says: how many messages wait in it, whether one calls on the person, who of it works now. */
export function partSummary(
  rows: readonly LabRow[],
  atWork: ReadonlySet<string>,
): { unread: number; mention: boolean; working: string[] } {
  let unread = 0;
  let mention = false;
  const working: string[] = [];
  for (const { row } of rows) {
    unread += row.unread;
    if (row.kind === "channel" && row.unread > 0 && row.mentions > 0) mention = true;
    if (row.kind === "dm" && row.with.type === "agent" && atWork.has(row.with.id)) working.push(row.with.id);
  }
  return { unread, mention, working };
}

/*
 * Todas grouped as the person chose (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-18), the web's on the phone:
 * by category (the person's categories, then the team's sectors, then "Outras conversas"), by kind (Agentes, Pessoas,
 * Grupos) or as one list. What the person pinned is a part of its own, "Fixadas", on top of the others. Kept on this
 * phone (`STORED.listGrouping`).
 */

/** The pinned conversations' part. */
export const PINNED_PART = "lab:pinned";

/** A kind's part, as the web names it. */
export const kindPart = (kind: ConversationKind) => `lab:kind:${kind}`;

/** A saved grouping read back; anything else (nothing saved, an older value) is "category", the default. */
export const groupingOf = (saved: string | null): ListGrouping =>
  LIST_GROUPINGS.includes(saved as ListGrouping) ? (saved as ListGrouping) : "category";

/** One part of Todas: what it holds and where its rows came from. */
export type TodasPart<S extends Sector> =
  | { id: string; kind: "pinned"; rows: LabRow[] }
  | { id: string; kind: "folder"; folder: SidebarFolder; rows: LabRow[] }
  | { id: string; kind: "sector"; sector: S; rows: LabRow[] }
  | { id: string; kind: "kind"; of: ConversationKind; rows: LabRow[] }
  | { id: string; kind: "rest"; rows: LabRow[] };

/**
 * Todas in parts, in the order they show, each with rows (a part with none is left out): "Fixadas" (`pinned`), then by
 * category the person's categories and the sectors (in the person's own `order`, else in that one) and the rest,
 * or by kind its three. Null where Todas stays one list: `grouping` "none", or nothing but the rest to show.
 */
export function todasParts<S extends Sector>(
  pinned: readonly LabRow[],
  rest: readonly LabRow[],
  grouping: ListGrouping,
  folders: readonly SidebarFolder[],
  sectors: readonly S[],
  order: readonly string[] = [],
): TodasPart<S>[] | null {
  if (grouping === "none") return null;
  let parts: TodasPart<S>[] = [];
  if (grouping === "category") {
    const filed = byFolder(rest, folders);
    const grouped = bySector(filed.rest, sectors);
    for (const { folder, rows } of filed.folders)
      parts.push({ id: folderPart(folder.id), kind: "folder", folder, rows });
    for (const { sector, rows } of grouped.sectors)
      parts.push({ id: sectorPart(sector.id), kind: "sector", sector, rows });
    parts = inPartOrder(parts, (p) => p.id, order);
    if (parts.length > 0 || pinned.length > 0) parts.push({ id: REST_PART, kind: "rest", rows: grouped.rest });
  } else {
    for (const { kind, rows } of byKind(rest)) parts.push({ id: kindPart(kind), kind: "kind", of: kind, rows });
  }
  if (pinned.length > 0 && parts.length > 0) parts.unshift({ id: PINNED_PART, kind: "pinned", rows: [...pinned] });
  const shown = parts.filter((p) => p.rows.length > 0);
  return shown.length > 0 ? shown : null;
}
