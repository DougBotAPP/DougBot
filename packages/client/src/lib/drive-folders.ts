import type { DriveFolder } from "../api/types";

/**
 * The Drive's folders as the apps walk them (docs/adr/doug-0036-drive-folders.md): the way down to one, what is in
 * one, a folder's path, and where a folder may move to.
 */

type Folder = Pick<DriveFolder, "id" | "parentId" | "name">;

const MAX_COLLATORS = 64;
let collatorCtor = Intl.Collator;
const collators = new Map<string, Intl.Collator>();

function nameCollator(locale?: string): Intl.Collator {
  if (Intl.Collator !== collatorCtor) {
    collators.clear();
    collatorCtor = Intl.Collator;
  }
  const key = locale ?? "";
  let col = collators.get(key);
  if (!col) {
    if (collators.size >= MAX_COLLATORS) {
      const oldest = collators.keys().next().value;
      if (oldest !== undefined) collators.delete(oldest);
    }
    col = new Intl.Collator(locale, { sensitivity: "base", numeric: true });
    collators.set(key, col);
  }
  return col;
}

function groupByParent<T extends Folder>(folders: T[]): Map<string | null, T[]> {
  const byParent = new Map<string | null, T[]>();
  for (const f of folders) {
    const key = f.parentId ?? null;
    let list = byParent.get(key);
    if (!list) {
      list = [];
      byParent.set(key, list);
    }
    list.push(f);
  }
  return byParent;
}

/** The folders from the top down to `id` (the folder last); [] for the top of the Drive or a folder gone. */
export function folderChain<T extends Folder>(folders: T[], id: string | null): T[] {
  if (!id) return [];
  const byId = new Map<string, T>();
  for (const f of folders) byId.set(f.id, f);
  const out: T[] = [];
  const seen = new Set<string>();
  for (let at = byId.get(id); at && !seen.has(at.id); at = at.parentId ? byId.get(at.parentId) : undefined) {
    seen.add(at.id);
    out.push(at);
  }
  out.reverse();
  return out;
}

/** The folders right under `parentId` (null: the top), by name in the reader's language. */
export function foldersIn<T extends Folder>(folders: T[], parentId: string | null, locale?: string): T[] {
  const compare = nameCollator(locale).compare;
  const out: T[] = [];
  for (const f of folders) {
    if ((f.parentId ?? null) === parentId) out.push(f);
  }
  return out.sort((a, b) => compare(a.name, b.name));
}

/** "Clientes / Aurora": a folder's way down, for a file's line; "" for the top. */
export function folderPathOf(folders: Folder[], id: string | null | undefined, separator = " / "): string {
  return folderChain(folders, id ?? null)
    .map((f) => f.name)
    .join(separator);
}

/** A folder and every folder under it: where it can't move to. */
export function folderAndBelow(folders: Folder[], id: string): Set<string> {
  const byParent = groupByParent(folders);
  const out = new Set<string>([id]);
  const stack = [id];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    const children = byParent.get(cur);
    if (!children) continue;
    for (const child of children) {
      if (!out.has(child.id)) {
        out.add(child.id);
        stack.push(child.id);
      }
    }
  }
  return out;
}

/** Every folder as a tree's rows, depth first, by name: the "Mover para…" list. */
export function folderRows<T extends Folder>(folders: T[], locale?: string): { folder: T; depth: number }[] {
  const byParent = groupByParent(folders);
  const compare = nameCollator(locale).compare;
  const out: { folder: T; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    const children = byParent.get(parentId);
    if (!children) return;
    children.sort((a, b) => compare(a.name, b.name));
    for (const f of children) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      out.push({ folder: f, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
