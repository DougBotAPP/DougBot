import {
  bySector,
  type ConversationPart,
  folderPart,
  LIST_GROUPINGS,
  type ListGrouping,
  type Sector,
  sectorOfTab,
  sectorPart,
  sectorsWith,
} from "@dougbot/client/lib/lab-list";
import { type LabRow, labKeyOf } from "./lab-list";
import type { ConversationRow } from "./logic";

export { folderPart, sectorPart };

/*
 * The team's sectors in Conversas (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-09), the web's on the phone: a
 * sector (an agent group, ADR 0083) the person sees an agent of is a chip after Todas and Não lidas, its agents alone;
 * on Todas, under the Doug and the pinned rows, each sector is a part that opens and closes, then "Outras conversas".
 * The rules themselves are the web's (`@dougbot/client/lib/lab-list`); what is here is how the phone keeps a part open
 * or closed, and what a closed part says. Pure, so it is unit-tested.
 */

export { partOpen, setAllParts, togglePart } from "@dougbot/client/lib/lab-list";

/**
 * The sectors with an agent the list shows, in the workspace's order: a sector of nobody the person sees has no chip
 * and no part. `rows` are the list's conversations (`useLabSource`).
 */
export function sectorsShown<S extends Sector>(sectors: readonly S[], rows: readonly ConversationRow[]): S[] {
  const keys = rows.flatMap((r) => {
    const key = labKeyOf(r);
    return key ? [{ key }] : [];
  });
  return sectorsWith(sectors, keys);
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

/** A saved grouping read back; anything else (nothing saved, an older value) is "category", the default. */
export const groupingOf = (saved: string | null): ListGrouping =>
  LIST_GROUPINGS.includes(saved as ListGrouping) ? (saved as ListGrouping) : "category";

export type TodasPart<S extends Sector> = ConversationPart<S, LabRow>;
export {
  conversationParts as todasParts,
  kindPart,
  PARTS_OPEN_UP_TO,
  PINNED_PART,
  partsOpenByDefault,
  REST_PART,
} from "@dougbot/client/lib/lab-list";
