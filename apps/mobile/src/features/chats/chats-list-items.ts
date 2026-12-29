import { type LabRow, labHalves } from "./lab-list";
import type { ConversationRow, HomeBlock } from "./logic";

/**
 * Conversas as one flat list (Android's virtualized home): every header, row and link of the home in the order the
 * screen draws them, each a typed item, so `LegendList` draws only what is on screen and recycles rows by their type.
 * Pure: the screen decides what each item looks like.
 */
export type ChatsVirtualItem =
  /** "NÃO LIDAS" and its count, over the unread conversations of Todas. */
  | { type: "unread-header"; key: string; count: number }
  /**
   * A label or a section's header: `all` is the "TODAS" label under the unread ones; `section` a collapsible section
   * of the sections' home (its block, whether it is closed); `others` the admin's channels they aren't in.
   */
  | {
      type: "section-header";
      key: string;
      kind: "all" | "section" | "others";
      block?: HomeBlock;
      collapsed: boolean;
      count: number;
    }
  /** A part of Todas ("Fixadas", a category, a sector…): its head alone, its rows follow while it is open. */
  | { type: "part-header"; key: string; id: string; collapsed: boolean }
  /** The hairline between two halves (the pinned, the groups, the agents and people). Drawn, never said. */
  | { type: "half-line"; key: string }
  /** One conversation: whether its agent moves, its pin mark. */
  | { type: "row"; key: string; row: ConversationRow; live: boolean; pinned: boolean }
  /** A section's "Ver todos", the archived channels' link, or an empty category's way to fill it. */
  | { type: "see-all"; key: string; kind: "section" | "archived" | "folder-edit"; block?: HomeBlock; count?: number }
  /** A channel an administrator reads without being in it (ADR 0151). */
  | { type: "other-channel"; key: string; channel: { id: string; name: string } }
  /** An empty category or an empty Não lidas, said in words. */
  | { type: "empty-folder"; key: string; folder: boolean };

export type ChatsVirtualItemType = ChatsVirtualItem["type"];

export interface ChatsVirtualInput {
  /** The lab's list split for Todas (`splitUnreadLab`), or null where it doesn't split. */
  unreadSplit: { unread: readonly LabRow[]; pinned: readonly LabRow[]; rest: readonly LabRow[] } | null;
  /** Todas in parts, each closed or open, or null where it stays one list. */
  parts?: readonly { id: string; pinned: boolean; open: boolean; rows: readonly LabRow[] }[] | null;
  /** The lab's list (pinned and the rest), or null on the sections' home. */
  labList: { pinned: readonly LabRow[]; rest: readonly LabRow[] } | null;
  /** The sections' home (Modo Dev, a personal workspace). */
  sections: readonly HomeBlock[];
  /** Channels an administrator reads without being in them. */
  others: readonly { id: string; name: string }[];
  /** How many channels are archived. */
  archived: number;
  /** The sections the person closed (and `OTHER_CHANNELS_KEY`). */
  collapsed: readonly string[];
  /** The lab's shape. */
  lab: boolean;
  /** Whether the pins are the person's own choice (the pin mark shows only then). */
  pinsChosen: boolean;
  /** The Doug's agent id, pinned above the list: never marked as pinned in it. */
  pinnedId: string | undefined;
  /** A category or a sector chosen over the list: its groups stand on top, as in its part of Todas. */
  halves?: boolean;
  /** The category chosen over the list, if any. */
  openFolder: { id: string } | null;
  /** Não lidas chosen over the list. */
  unreadOnly: boolean;
  /** The Doug's card shows above the list. */
  showPinnedDoug?: boolean;
}

/** The key the admin's other channels' section is remembered by (as `useHomeCollapsed` keeps it). */
export const OTHER_CHANNELS_KEY = "otherChannels";

/** A group's row, an agent's or a person's (`ListRow` `convo`), the hairline with its air, and a header or a link: the
 * list's guesses before it measures. */
export const CHATS_ROW_SIZE = 62;
export const CHATS_DIRECT_SIZE = 50;
export const CHATS_LINE_SIZE = 17;
export const CHATS_HEADER_SIZE = 38;

/** The home's items in the order the screen draws them. */
export function buildChatsVirtualItems(input: ChatsVirtualInput): ChatsVirtualItem[] {
  const items: ChatsVirtualItem[] = [];
  const seenRowKeys = new Set<string>();
  const nextRowKey = (preferred: string, fallback: string) => {
    const base = seenRowKeys.has(preferred) ? fallback : preferred;
    let unique = base;
    let suffix = 1;
    while (seenRowKeys.has(unique)) {
      unique = `${base}#${suffix}`;
      suffix += 1;
    }
    seenRowKeys.add(unique);
    return unique;
  };
  const isDoug = (r: ConversationRow) =>
    input.pinnedId !== undefined && r.kind === "dm" && r.with.type === "agent" && r.with.id === input.pinnedId;
  // The lab's rows preserve `row:${r.row.key}` across unread/pinned/rest transitions so LegendList recycles in place.
  const labRows = (rows: readonly LabRow[], pinned: boolean, group: string) => {
    for (const r of rows) {
      items.push({
        type: "row",
        key: nextRowKey(`row:${r.row.key}`, `${group}:${r.row.key}`),
        row: r.row,
        live: true,
        pinned: pinned && !isDoug(r.row),
      });
    }
  };
  // `marked`: the pinned rows carry the pin; under "Fixadas" the head says it once for all of them.
  const labStretch = (
    list: { pinned: readonly LabRow[]; rest: readonly LabRow[] },
    mixed: boolean,
    group: string,
    marked = true,
  ) => {
    labHalves(list, mixed).forEach((half, i) => {
      if (i > 0) items.push({ type: "half-line", key: `line:${group}:${i}` });
      labRows(half.rows, marked && half.pinned && input.pinsChosen, group);
    });
  };

  const collapsed = !(input.lab && input.labList) || input.others.length > 0 ? new Set(input.collapsed) : null;

  if (input.lab && input.labList) {
    const split = input.unreadSplit;
    if (input.parts) {
      for (const part of input.parts) {
        items.push({ type: "part-header", key: `part:${part.id}`, id: part.id, collapsed: !part.open });
        if (!part.open) continue;
        const rows = part.pinned ? { pinned: part.rows, rest: [] } : { pinned: [], rest: part.rows };
        labStretch(rows, false, part.id, false);
      }
    } else if (split && split.unread.length > 0) {
      items.push({ type: "unread-header", key: "unread-header", count: split.unread.length });
      labRows(split.unread, false, "unread");
      if (split.pinned.length > 0 || split.rest.length > 0)
        items.push({ type: "section-header", key: "all-header", kind: "all", collapsed: false, count: 0 });
      labStretch(split, true, "all");
    } else {
      labStretch(input.labList, !input.halves, "all");
    }
    const nothing = !input.showPinnedDoug && input.labList.pinned.length === 0 && input.labList.rest.length === 0;
    if (nothing && (input.openFolder || input.unreadOnly))
      items.push({ type: "empty-folder", key: "empty-folder", folder: Boolean(input.openFolder) });
    if (nothing && input.openFolder) items.push({ type: "see-all", key: "folder-edit", kind: "folder-edit" });
  } else {
    for (const s of input.sections) {
      const off = collapsed?.has(s.key) ?? false;
      items.push({
        type: "section-header",
        key: `section:${s.key}`,
        kind: "section",
        block: s,
        collapsed: off,
        count: s.total,
      });
      // The pin mark only for what the person pinned inside open sections, never Doug or closed-category unread subsets.
      const rowOf = (r: ConversationRow, i: number, live: boolean, allowPin: boolean) => {
        items.push({
          type: "row",
          key: nextRowKey(`section:${s.key}:${r.key}`, `section:${s.key}:${r.key}:${i}`),
          row: r,
          live,
          pinned: allowPin && input.pinsChosen && i < (s.pinned ?? 0) && !isDoug(r),
        });
      };
      if (off) {
        // A closed category keeps its unread channels in sight, as on the web.
        if (s.categoryId)
          s.unread.forEach((r, i) => {
            rowOf(r, i, true, false);
          });
        continue;
      }
      s.rows.forEach((r, i) => {
        rowOf(r, i, true, true);
      });
      if (s.more) items.push({ type: "see-all", key: `see-all:${s.key}`, kind: "section", block: s });
    }
  }

  if (input.others.length > 0) {
    const off = collapsed?.has(OTHER_CHANNELS_KEY) ?? false;
    items.push({
      type: "section-header",
      key: "others-header",
      kind: "others",
      collapsed: off,
      count: input.others.length,
    });
    if (!off)
      for (const o of input.others)
        items.push({ type: "other-channel", key: `other:${o.id}`, channel: { id: o.id, name: o.name } });
  }
  if (input.archived > 0) items.push({ type: "see-all", key: "archived", kind: "archived", count: input.archived });
  return items;
}

/** The item's type, for `LegendList`'s recycling: a row is only reused as one of its own size. */
export const getChatsItemType = (item: ChatsVirtualItem): ChatsVirtualItemType | "direct" =>
  item.type === "row" && item.row.kind === "dm" ? "direct" : item.type;

/** The item's guessed height before it is measured. */
export const estimatedChatsItemSize = (item: ChatsVirtualItem): number =>
  item.type === "row"
    ? item.row.kind === "dm"
      ? CHATS_DIRECT_SIZE
      : CHATS_ROW_SIZE
    : item.type === "half-line"
      ? CHATS_LINE_SIZE
      : CHATS_HEADER_SIZE;

/** The item's key, stable across renders. */
export const chatsItemKey = (item: ChatsVirtualItem): string => item.key;
