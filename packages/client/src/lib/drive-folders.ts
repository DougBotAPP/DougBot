import type { DriveFolder } from "../api/types";

type Folder = Pick<DriveFolder, "id" | "parentId" | "name">;

/** Index a single Drive response. A rename or move replaces the query data and its index together. */
export function folderIndex<T extends Folder>(folders: T[]) {
  const byId = new Map<string, T>();
  for (const f of folders) byId.set(f.id, f);
  return byId;
}

export function folderChildren<T extends Folder>(folders: T[]) {
  const children = new Map<string | null, T[]>();
  for (const f of folders) {
    const parent = f.parentId ?? null;
    const siblings = children.get(parent);
    if (siblings) siblings.push(f);
    else children.set(parent, [f]);
  }
  return children;
}

/** Root first. Stop at a missing parent or a repeated id, even with a damaged response. */
export function folderChain<T extends Folder>(folders: T[] | ReadonlyMap<string, T>, id: string | null): T[] {
  const byId = Array.isArray(folders) ? folderIndex(folders) : folders;
  const out: T[] = [];
  const seen = new Set<string>();
  for (let at = id; at && !seen.has(at); ) {
    const f = byId.get(at);
    if (!f) break;
    seen.add(at);
    out.push(f);
    at = f.parentId;
  }
  return out.reverse();
}

function byFolderName(locale?: string) {
  let collator: Intl.Collator | undefined;
  return (a: Folder, b: Folder) => {
    collator ??= new Intl.Collator(locale, { sensitivity: "base", numeric: true });
    return collator.compare(a.name, b.name);
  };
}

/** Direct children only, ordered in the reader's language. */
export function foldersIn<T extends Folder>(
  folders: T[] | ReadonlyMap<string | null, T[]>,
  parentId: string | null,
  locale?: string,
): T[] {
  const list = Array.isArray(folders)
    ? folders.filter((f) => (f.parentId ?? null) === parentId)
    : (folders.get(parentId)?.slice() ?? []);
  return list.sort(byFolderName(locale));
}

export function folderPathOf(
  folders: Folder[] | ReadonlyMap<string, Folder>,
  id: string | null | undefined,
  separator = " / ",
): string {
  return folderChain(folders, id ?? null)
    .map((f) => f.name)
    .join(separator);
}

/** A folder can't move to itself or any descendant. Set iteration visits newly added ids exactly once. */
export function folderAndBelow(folders: Folder[], id: string): Set<string> {
  const children = folderChildren(folders);
  const out = new Set([id]);
  for (const parent of out) for (const child of children.get(parent) ?? []) out.add(child.id);
  return out;
}

/** Every folder as a tree's rows, depth first, by name for the move dialog. */
export function folderRows<T extends Folder>(folders: T[], locale?: string): { folder: T; depth: number }[] {
  const children = folderChildren(folders);
  const compare = byFolderName(locale);
  const out: { folder: T; depth: number }[] = [];
  const stack: typeof out = [];
  const seen = new Set<string>();
  const pushChildren = (parent: string | null, depth: number) => {
    const siblings = children.get(parent);
    if (!siblings) return;
    if (siblings.length > 1) siblings.sort(compare);
    for (let i = siblings.length - 1; i >= 0; i--) {
      const folder = siblings[i];
      if (folder) stack.push({ folder, depth });
    }
  };
  pushChildren(null, 0);
  for (let row = stack.pop(); row; row = stack.pop()) {
    if (seen.has(row.folder.id)) continue;
    seen.add(row.folder.id);
    out.push(row);
    pushChildren(row.folder.id, row.depth + 1);
  }
  return out;
}
