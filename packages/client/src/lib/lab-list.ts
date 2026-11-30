import type { SidebarFolder } from "../api/types";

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
export const byLatest = <T extends Listed>(rows: readonly T[]) =>
  [...rows].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || a.name.localeCompare(b.name));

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
  const top = byLatest(rows.filter((r) => pinned.has(r.key)));
  const inFolder = new Map<string, string>();
  for (const f of folders) for (const k of f.items) if (!inFolder.has(k)) inFolder.set(k, f.id);
  const loose = rows.filter((r) => !pinned.has(r.key));
  return {
    pinned: top,
    folders: folders.map((folder) => ({
      folder,
      rows: byLatest(loose.filter((r) => inFolder.get(r.key) === folder.id)),
    })),
    rest: byLatest(loose.filter((r) => !inFolder.has(r.key))),
  };
}

/**
 * The list as WhatsApp's chats (the owner, 29 November 2026: "de cima pra baixo da última mensagem"): one list with
 * no sections, what the person pinned on top, then everything by its last message, newest first. Categories are tabs
 * over the list, not sections in it: with `folderId` only that category's conversations (its pinned ones on top too).
 */
export function chatList<T extends Listed>(
  rows: readonly T[],
  pinned: ReadonlySet<string>,
  folders: readonly SidebarFolder[] = [],
  folderId: string | null = null,
): T[] {
  const folder = folderId ? folders.find((f) => f.id === folderId) : undefined;
  const inside = folderId ? new Set(folder?.items ?? []) : null;
  const shown = inside ? rows.filter((r) => inside.has(r.key)) : rows;
  return [...byLatest(shown.filter((r) => pinned.has(r.key))), ...byLatest(shown.filter((r) => !pinned.has(r.key)))];
}

/** At most this many categories, and names this long (the server's `SIDEBAR_FOLDER_LIMIT`, `…_NAME_MAX`). */
export const FOLDER_LIMIT = 20;
export const FOLDER_NAME_MAX = 40;

/** A new category at the end, with `key` in it when given (out of any other); null when the name is empty or full. */
export function addFolder(
  folders: readonly SidebarFolder[],
  name: string,
  id: string,
  key?: ConversationKey,
): SidebarFolder[] | null {
  const shown = name.trim().slice(0, FOLDER_NAME_MAX);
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
  const chosen = [...new Set(keys)];
  const picked = new Set<string>(chosen);
  return folders.map((f) =>
    f.id === folderId ? { ...f, items: chosen } : { ...f, items: f.items.filter((k) => !picked.has(k)) },
  );
}

export const renameFolder = (folders: readonly SidebarFolder[], id: string, name: string) => {
  const shown = name.trim().slice(0, FOLDER_NAME_MAX);
  return shown ? folders.map((f) => (f.id === id ? { ...f, name: shown } : f)) : [...folders];
};

/** The category goes; its conversations go back to the list. */
export const deleteFolder = (folders: readonly SidebarFolder[], id: string) => folders.filter((f) => f.id !== id);

/** The category a conversation is in, if any. */
export const folderOf = (folders: readonly SidebarFolder[], key: string) =>
  folders.find((f) => f.items.includes(key)) ?? null;
