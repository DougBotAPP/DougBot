import { SIDEBAR_FOLDER_LIMIT as FOLDER_LIMIT, sidebarFolderName } from "@dougbot/tokens/sidebar";
import { compareUtc } from "@dougbot/ui/session-roots";
import type { TFunction } from "i18next";
import type { SidebarFolder } from "../api/types";
import { placeAmong } from "./sidebar-view";

/*
 * The lab's conversation list (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26), as a chat app's: one list,
 * what the person pinned first, then everything else by its last message, newest on top. Sections show only when the
 * person makes their own categories (`SidebarView.folders`). Pure, for the web and the phone app.
 */

/** A conversation's key in a category: `a:<agent id>`, `p:<user id>` or `c:<channel id>`. */
export type ConversationKey = `${"a" | "p" | "c"}:${string}`;

/** What the list needs of a conversation. */
export interface Listed {
  key: ConversationKey;
  name: string;
  /** Its last message (or when it opened); null: never spoke. */
  at: string | null;
}

/** Newest first; never spoke, by name after them. */
const latest = (a: Listed, b: Listed) => compareUtc(b.at ?? "", a.at ?? "") || a.name.localeCompare(b.name);
export const byLatest = <T extends Listed>(rows: readonly T[]) => [...rows].sort(latest);

// A conversation belongs to the first matching part. Fill all parts in one walk, keeping input order.
function partition<T extends Listed, G>(
  rows: readonly T[],
  groups: readonly G[],
  keys: (group: G) => readonly string[],
  pins?: ReadonlySet<string>,
) {
  const destination = new Map<string, T[]>();
  const parts = groups.map((group) => {
    const rows: T[] = [];
    for (const key of keys(group)) if (!destination.has(key)) destination.set(key, rows);
    return { group, rows };
  });
  const pinned: T[] = [],
    rest: T[] = [];
  for (const row of rows) (pins?.has(row.key) ? pinned : (destination.get(row.key) ?? rest)).push(row);
  return { parts, pinned, rest };
}

/**
 * The list in its places: the pinned rows (newest first), each category with its rows (in the person's order of
 * categories, a pinned row staying on top rather than in its category), and the rest. A category stays while empty, so
 * the person sees where to put things.
 */
export function arrangeConversations<T extends Listed>(
  rows: readonly T[],
  pinned: ReadonlySet<string>,
  folders: readonly SidebarFolder[],
): { pinned: T[]; folders: { folder: SidebarFolder; rows: T[] }[]; rest: T[] } {
  const buckets = partition(rows, folders, (f) => f.items, pinned);
  return {
    pinned: byLatest(buckets.pinned),
    folders: buckets.parts.map(({ group: folder, rows }) => ({ folder, rows: byLatest(rows) })),
    rest: byLatest(buckets.rest),
  };
}

/**
 * The list as WhatsApp's chats (the owner, 29 November 2026: "de cima pra baixo da última mensagem"): one list with
 * no sections, what the person pinned on top, then everything by its last message, newest first. Categories are tabs
 * over the list, not sections in it: with `folderId` only that category's conversations (its pinned ones on top too).
 */
export function chatParts<T extends Listed>(
  rows: readonly T[],
  pinned: ReadonlySet<string>,
  folders: readonly SidebarFolder[] = [],
  folderId: string | null = null,
  pinSort: "saved" | "recent" = "saved",
) {
  const folder = folderId ? folders.find((f) => f.id === folderId) : undefined;
  const inside = folderId ? new Set(folder?.items ?? []) : null;
  const top: T[] = [],
    rest: T[] = [];
  for (const row of rows) {
    if (!inside || inside.has(row.key)) (pinned.has(row.key) ? top : rest).push(row);
  }
  top.sort(latest);
  if (pinSort === "saved") orderPins(top, pinned);
  return { pinned: top, rest: rest.sort(latest) };
}

/** The flat view puts the latest pin first. */
export function chatList<T extends Listed>(
  rows: readonly T[],
  pinned: ReadonlySet<string>,
  folders: readonly SidebarFolder[] = [],
  folderId: string | null = null,
): T[] {
  const parts = chatParts(rows, pinned, folders, folderId, "recent");
  return parts.pinned.concat(parts.rest);
}

function orderPins<T extends Listed>(top: T[], pinned: ReadonlySet<string>) {
  if (top.length < 2) return top;
  const place = new Map([...pinned].map((key, i) => [key, i]));
  return top.sort((a, b) => (place.get(a.key) ?? 0) - (place.get(b.key) ?? 0));
}

/** chatList puts all pins first by activity. The strip and grouped views restore their saved order. */
export function pinsApart<T extends Listed>(
  listed: readonly T[],
  pinned: ReadonlySet<string>,
): { pinned: T[]; rest: T[] } {
  let count = 0;
  for (const row of listed) {
    if (!pinned.has(row.key)) break;
    count++;
  }
  return {
    pinned: orderPins(listed.slice(0, count), pinned),
    rest: listed.slice(count),
  };
}

export { SIDEBAR_FOLDER_NAME_MAX as FOLDER_NAME_MAX } from "@dougbot/tokens/sidebar";
export { FOLDER_LIMIT };

/** A new category at the end, with `key` in it when given (out of any other); null when the name is empty or full. */
export function addFolder(
  folders: readonly SidebarFolder[],
  name: string,
  id: string,
  key?: ConversationKey,
): SidebarFolder[] | null {
  const shown = sidebarFolderName(name);
  if (!shown || folders.length >= FOLDER_LIMIT) return null;
  const out = key ? moveToFolder(folders, key, null) : [...folders];
  return [...out, { id, name: shown, items: key ? [key] : [] }];
}

/** `key` into the category `folderId`, out of the one it was in; `null` takes it out of every category. */
export function moveToFolder(
  folders: readonly SidebarFolder[],
  key: ConversationKey,
  folderId: string | null,
): SidebarFolder[] {
  // A destination can disappear on another device while the menu is open.
  if (folderId !== null && !folders.some((f) => f.id === folderId)) return [...folders];
  return folders.map((f) => {
    const items = f.items.filter((k) => k !== key);
    return { ...f, items: f.id === folderId ? [...items, key] : items };
  });
}

/**
 * The category `folderId` holds exactly `keys` (in that order), chosen in its dialog: each one leaves any other
 * category, since a conversation is in one at most; what left this one goes back to the list.
 */
export function setFolderItems(
  folders: readonly SidebarFolder[],
  folderId: string,
  keys: readonly ConversationKey[],
): SidebarFolder[] {
  if (!folders.some((f) => f.id === folderId)) return [...folders];
  const picked = new Set<string>(keys);
  const chosen = [...picked];
  return folders.map((f) =>
    f.id === folderId ? { ...f, items: chosen } : { ...f, items: f.items.filter((k) => !picked.has(k)) },
  );
}

export const renameFolder = (folders: readonly SidebarFolder[], id: string, name: string) => {
  const shown = sidebarFolderName(name);
  return shown ? folders.map((f) => (f.id === id ? { ...f, name: shown } : f)) : [...folders];
};

/** The category goes; its conversations go back to the list. */
export const deleteFolder = (folders: readonly SidebarFolder[], id: string) => folders.filter((f) => f.id !== id);

/** First matching category per conversation for a whole list. The web editor excludes itself. */
export function folderMembership(folders: readonly SidebarFolder[], except?: string) {
  const index = new Map<string, SidebarFolder>();
  for (const folder of folders) {
    if (folder.id !== except) for (const key of folder.items) if (!index.has(key)) index.set(key, folder);
  }
  return index;
}

/** The category a conversation is in, if any. */
export const folderOf = (folders: readonly SidebarFolder[], key: string) =>
  folders.find((f) => f.items.includes(key)) ?? null;

/*
 * The team's sectors in the list (issue #486, docs/adr/doug-0045-simple-mode.md addendum 2026-12-09): a sector is an
 * agent group (ADR 0083), the same for everyone in the workspace. Each one is a tab over the list, as a category is,
 * and on Todas the list stands in them, each one closing on its own. An agent put in a sector is in its tab and its
 * part at once: nobody files it twice.
 */

/** What the list needs of a sector: its agents, in the workspace's order of sectors. */
export interface Sector {
  id: string;
  name: string;
  agentIds: readonly string[];
}

const SECTOR_TAB = "sector:";

/** A sector's tab among the list's tabs: never a category's, whose ids carry no colon. */
export const sectorTab = (sectorId: string) => `${SECTOR_TAB}${sectorId}`;

/** The sector a tab stands for, or null for Todas, Não lidas and the person's categories. */
export const sectorOfTab = (tab: string) => (tab.startsWith(SECTOR_TAB) ? tab.slice(SECTOR_TAB.length) : null);

/** The sectors as categories for `chatList`: each holds its agents' conversations, under its tab's id. */
export const sectorFolders = (sectors: readonly Sector[]): SidebarFolder[] =>
  sectors.map((s) => ({ id: sectorTab(s.id), name: s.name, items: s.agentIds.map((id) => `a:${id}`) }));

/** The sectors with at least one of `rows` in them, in their order: a sector of nobody the person sees has no tab. */
export function sectorsWith<S extends Sector>(sectors: readonly S[], rows: readonly Pick<Listed, "key">[]): S[] {
  const keys = new Set(rows.map((r) => r.key));
  return sectors.filter((s) => s.agentIds.some((id) => keys.has(`a:${id}`)));
}

/**
 * Todas in its sectors: each sector with its agents' rows in the order they came (the list's, newest first), then
 * every other conversation (groups, people, the agents of no sector). A sector none of `rows` is in is left out, and an
 * agent in two sectors shows in the first.
 */
export function bySector<S extends Sector, T extends Listed>(
  rows: readonly T[],
  sectors: readonly S[],
  includeEmpty = false,
): { sectors: { sector: S; rows: T[] }[]; rest: T[] } {
  const { parts, rest } = partition(rows, sectors, (s) => s.agentIds.map((id) => `a:${id}`));
  return {
    sectors: parts.flatMap(({ group: sector, rows }) => (includeEmpty || rows.length ? [{ sector, rows }] : [])),
    rest,
  };
}

/*
 * Todas grouped (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-18): a list that only runs by its last message
 * read as a mess once it held a few dozen conversations, and pinned faces with no name told nobody which chat was
 * which. Each person chooses, in this browser, how Todas stands: in their categories and the team's sectors, by kind
 * of conversation, or as one list; and whether what they pinned shows as rows with its name or as a strip of faces.
 */

/** How Todas stands: in categories and sectors, by kind, or as one list. */
export type ListGrouping = "category" | "kind" | "none";
export const LIST_GROUPINGS: readonly ListGrouping[] = ["category", "kind", "none"];

/** How the pinned conversations show on Todas: rows with their name (the default) or a strip of faces. */
export type PinsLook = "rows" | "faces";
export const PINS_LOOKS: readonly PinsLook[] = ["rows", "faces"];

export interface ListArrangement {
  group: ListGrouping;
  pins: PinsLook;
}

export const DEFAULT_ARRANGEMENT: ListArrangement = { group: "category", pins: "rows" };

/** A saved arrangement read back; anything unknown (an older or a broken value) is the default's. */
export function arrangementOf(saved: unknown): ListArrangement {
  const v = (saved && typeof saved === "object" ? saved : {}) as Partial<Record<keyof ListArrangement, unknown>>;
  return {
    group: LIST_GROUPINGS.includes(v.group as ListGrouping) ? (v.group as ListGrouping) : DEFAULT_ARRANGEMENT.group,
    pins: PINS_LOOKS.includes(v.pins as PinsLook) ? (v.pins as PinsLook) : DEFAULT_ARRANGEMENT.pins,
  };
}

/** The kinds of conversation, in the order Todas shows them by kind. */
export type ConversationKind = "agents" | "people" | "groups";
export const CONVERSATION_KINDS: readonly ConversationKind[] = ["agents", "people", "groups"];

/** A conversation's kind, read from its key. */
export const kindOfKey = (key: ConversationKey): ConversationKind =>
  key.startsWith("a:") ? "agents" : key.startsWith("p:") ? "people" : "groups";

/**
 * A category's conversations in its two halves (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-24): its groups on
 * top, then the agents and the people together, each half in the order the rows came (the list's, newest first).
 */
export function groupsFirst<T extends Listed>(rows: readonly T[]): { groups: T[]; direct: T[] } {
  return {
    groups: rows.filter((r) => kindOfKey(r.key) === "groups"),
    direct: rows.filter((r) => kindOfKey(r.key) !== "groups"),
  };
}

/** Todas by kind: agents, people, then groups, each in the order the rows came; a kind with none left out. */
export function byKind<T extends Listed>(rows: readonly T[]): { kind: ConversationKind; rows: T[] }[] {
  return CONVERSATION_KINDS.map((kind) => ({ kind, rows: rows.filter((r) => kindOfKey(r.key) === kind) })).filter(
    (part) => part.rows.length > 0,
  );
}

/**
 * Todas in the person's categories: each one with its rows in the order they came (the list's, newest first), in the
 * person's order of categories, then the rest. A category with none of `rows` is left out (its tab still shows it), and
 * a conversation in two categories shows in the first.
 */
export function byFolder<T extends Listed>(
  rows: readonly T[],
  folders: readonly SidebarFolder[],
  includeEmpty = false,
): { folders: { folder: SidebarFolder; rows: T[] }[]; rest: T[] } {
  const { parts, rest } = partition(rows, folders, (f) => f.items);
  return {
    folders: parts.flatMap(({ group: folder, rows }) => (includeEmpty || rows.length ? [{ folder, rows }] : [])),
    rest,
  };
}

/*
 * The categories and the team's sectors in the order the person gave them (docs/adr/doug-0045-simple-mode.md, addendum
 * 2026-12-25): `SidebarView.partOrder`, the parts' own ids, the same on every device.
 */

/**
 * Whether a part is open, from what the person did (`stored`, `STORED.sectorParts`): closed by them (`<id>`), opened
 * by them where it starts closed (`+<id>`), else `byDefault`. The web's rule (`useSidebarSections`).
 */
export function partOpen(stored: readonly string[] | ReadonlySet<string>, id: string, byDefault: boolean): boolean {
  const has = (key: string) => ("has" in stored ? stored.has(key) : stored.includes(key));
  return !has(id) && (byDefault || has(`+${id}`));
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
  const changed = new Set(ids.flatMap((id) => [id, `+${id}`]));
  const rest = stored.filter((k) => !changed.has(k));
  return [...rest, ...ids.map((id) => (open ? `+${id}` : id))];
}

/** A category's part of Todas. */
export const folderPart = (folderId: string) => `lab:folder:${folderId}` as const;

/** A sector's part of Todas. */
export const sectorPart = (sectorId: string) => `group:${sectorId}` as const;

/** `items` in the person's order; the ones with no place in it (never moved, or made since) after them, as they came. */
export function inPartOrder<T>(items: readonly T[], idOf: (item: T) => string, order: readonly string[] = []): T[] {
  if (order.length === 0) return [...items];
  const place = new Map(order.map((id, i) => [id, i]));
  const at = (item: T) => place.get(idOf(item)) ?? order.length;
  return [...items].sort((a, b) => at(a) - at(b));
}

/**
 * The whole order once part `id` stands at `to` among the parts `shown`: one the list leaves out, empty or of nobody
 * the person sees, keeps its place among the others. Null when that moves nothing.
 */
export function movePart(all: readonly string[], shown: readonly string[], id: string, to: number): string[] | null {
  if (!all.includes(id) || shown.indexOf(id) === to) return null;
  const next = all.filter((x) => x !== id);
  next.splice(placeAmong(all, shown, id, to), 0, id);
  return next.every((x, i) => x === all[i]) ? null : next;
}

/** A team with more agents than this starts with its parts closed, as the web's. */
export const PARTS_OPEN_UP_TO = 12;

/** The part that holds every conversation in no sector ("Outras conversas"). */
export const REST_PART = "lab:rest";

/** Whether a part is open by default: open while the team is small. */
export const partsOpenByDefault = (agents: number) => agents <= PARTS_OPEN_UP_TO;

/** The pinned conversations' part. */
export const PINNED_PART = "lab:pinned";

/** A kind's part, as the web names it. */
export const kindPart = (kind: ConversationKind) => `lab:kind:${kind}` as const;

/** One part of Todas: what it holds and where its rows came from. */
export type ConversationPart<S extends Sector, T extends Listed> =
  | { id: typeof PINNED_PART; kind: "pinned"; rows: T[] }
  | { id: ReturnType<typeof folderPart>; kind: "folder"; folder: SidebarFolder; rows: T[] }
  | { id: ReturnType<typeof sectorPart>; kind: "sector"; sector: S; rows: T[] }
  | { id: ReturnType<typeof kindPart>; kind: "kind"; of: ConversationKind; rows: T[] }
  | { id: typeof REST_PART; kind: "rest"; rows: T[] };

/**
 * Todas in parts, in the order they show, each with rows (a part with none is left out): "Fixadas" (`pinned`), then by
 * category the person's categories and the sectors (in the person's own `order`, else in that one) and the rest,
 * or by kind its three. Null where Todas stays one list: `grouping` "none", or nothing but the rest to show.
 */
export function conversationParts<S extends Sector, T extends Listed>(
  pinned: readonly T[],
  rest: readonly T[],
  grouping: ListGrouping,
  folders: readonly SidebarFolder[],
  sectors: readonly S[],
  order: readonly string[] = [],
  // A held row can land in an empty folder. Only managers can add agents to empty sectors.
  dragging?: { manageSectors: boolean } | undefined,
): ConversationPart<S, T>[] | null {
  if (grouping === "none") return null;
  let parts: ConversationPart<S, T>[] = [];
  if (grouping === "category") {
    const filed = byFolder(rest, folders, !!dragging);
    const grouped = bySector(filed.rest, sectors, dragging?.manageSectors);
    for (const { folder, rows } of filed.folders)
      parts.push({ id: folderPart(folder.id), kind: "folder", folder, rows });
    for (const { sector, rows } of grouped.sectors)
      parts.push({ id: sectorPart(sector.id), kind: "sector", sector, rows });
    parts = inPartOrder(parts, (p) => p.id, order);
    if (parts.length > 0 || pinned.length > 0) parts.push({ id: REST_PART, kind: "rest", rows: grouped.rest });
  } else {
    for (const { kind, rows } of byKind(rest)) parts.push({ id: kindPart(kind), kind: "kind", of: kind, rows });
  }
  if ((pinned.length > 0 || dragging) && parts.length > 0)
    parts.unshift({ id: PINNED_PART, kind: "pinned", rows: [...pinned] });
  const shown = dragging ? parts : parts.filter((p) => p.rows.length > 0);
  return shown.length > 0 ? shown : null;
}

export function partTitle(part: ConversationPart<Sector, Listed>, t: TFunction) {
  switch (part.kind) {
    case "folder":
      return part.folder.name;
    case "sector":
      return part.sector.name;
    case "kind":
      return t(`lab.kinds.${part.of}`);
    case "pinned":
      return t("lab.pinned");
    case "rest":
      return t("lab.sectors.rest");
  }
}

/** A sector and a folder can share an id. Keep tab keys distinct from persisted part ids. */
export function conversationTabs<S extends Sector>(
  sectors: readonly S[],
  folders: readonly SidebarFolder[],
  order?: readonly string[],
) {
  return inPartOrder(
    [
      ...sectors.map((sector) => ({
        key: sectorTab(sector.id),
        part: sectorPart(sector.id),
        label: sector.name,
        sector,
        folder: null,
      })),
      ...folders.map((folder) => ({
        key: folder.id,
        part: folderPart(folder.id),
        label: folder.name,
        sector: null,
        folder,
      })),
    ],
    (tab) => tab.part,
    order,
  );
}
