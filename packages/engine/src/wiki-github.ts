import { SECRET_FILE } from "./agent-import";
import { ValidationError } from "./errors";
import { can, requirePermission } from "./organizations";
import { type GithubReadDeps, linkedRepository } from "./skills";
import { inflateZipEntry, zip } from "./zip";

/**
 * Notes for the wiki from a GitHub link (a repository, a folder or one Markdown file): what the app's own import
 * reads from a folder, as one zip. Notes always; the files they may embed while they fit.
 */
export const WIKI_GITHUB_LIMITS = { bytes: 100 * 1024 * 1024, fileBytes: 50 * 1024 * 1024, notes: 5000 };

const NOTE = /\.(md|markdown)$/i;
/** What a note may embed (the Drive's kinds the import sends). */
const ATTACHMENT = /\.(png|jpe?g|gif|webp|svg|avif|bmp|pdf|mp4|mov|webm|mp3|wav|m4a|ogg|xlsx?|csv|docx?|pptx?|txt)$/i;
/** Scans note text in one pass for any embeddable extension (matches the exact set in `ATTACHMENT`). */
const EXT_SCAN = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|pdf|mp4|mov|webm|mp3|wav|m4a|ogg|xlsx?|csv|docx?|pptx?|txt)/gi;
const UTF8 = new TextDecoder();

/** Leading and trailing `/` stripped in linear time (avoids quadratic `/\/+$/` backtracking on interior slash runs). */
function trimSlashes(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) === 47) start++;
  while (end > start && s.charCodeAt(end - 1) === 47) end--;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

interface RevNode {
  next: Map<number, RevNode>;
  ids?: number[];
}

/**
 * Finds which eligible attachment paths are named (literally or `encodeURIComponent`-encoded) in any note, in O(T)
 * without joining all notes into one string: extensions anchor a single scan per note and match candidate basenames
 * backwards through a reversed suffix trie per exact extension.
 */
function findNamedAttachments<T extends { path: string }>(
  notes: readonly { data: Uint8Array }[],
  candidates: readonly T[],
  nameOf: (path: string) => string,
): T[] {
  if (candidates.length === 0) return [];
  const trees = new Map<string, RevNode>();
  const newlineCands: { idx: number; name: string; enc: string }[] = [];

  const addNeedle = (ext: string, prefix: string, idx: number) => {
    let root = trees.get(ext);
    if (!root) {
      root = { next: new Map() };
      trees.set(ext, root);
    }
    let node = root;
    for (let i = prefix.length - 1; i >= 0; i--) {
      const ch = prefix.charCodeAt(i);
      let child = node.next.get(ch);
      if (!child) {
        child = { next: new Map() };
        node.next.set(ch, child);
      }
      node = child;
    }
    if (!node.ids) node.ids = [];
    node.ids.push(idx);
  };

  for (let idx = 0; idx < candidates.length; idx++) {
    const cand = candidates[idx];
    if (!cand) continue;
    const p = cand.path;
    const m = ATTACHMENT.exec(p);
    if (!m) continue;
    const name = nameOf(p);
    const enc = encodeURIComponent(name);
    if (name.includes("\n")) {
      newlineCands.push({ idx, name, enc });
      continue;
    }
    const ext = m[0];
    addNeedle(ext, name.slice(0, name.length - ext.length), idx);
    if (enc !== name) addNeedle(ext, enc.slice(0, enc.length - ext.length), idx);
  }

  const matched = new Uint8Array(candidates.length);
  let remaining = candidates.length - newlineCands.length;

  const probe = (str: string, extStart: number, root: RevNode) => {
    if (root.ids) {
      for (const id of root.ids) {
        if (!matched[id]) {
          matched[id] = 1;
          remaining--;
        }
      }
    }
    let node: RevNode | undefined = root;
    for (let i = extStart - 1; i >= 0; i--) {
      node = node.next.get(str.charCodeAt(i));
      if (!node) break;
      if (node.ids) {
        for (const id of node.ids) {
          if (!matched[id]) {
            matched[id] = 1;
            remaining--;
          }
        }
      }
    }
  };

  const scanStr = (str: string) => {
    EXT_SCAN.lastIndex = 0;
    for (let m = EXT_SCAN.exec(str); m !== null; m = EXT_SCAN.exec(str)) {
      const ext = m[0];
      const root = trees.get(ext);
      if (root) probe(str, m.index, root);
      // `.xlsx`/`.docx`/`.pptx` also contain `.xls`/`.doc`/`.ppt` starting at the same dot.
      if (ext.length === 5 && (ext.charCodeAt(4) === 120 || ext.charCodeAt(4) === 88)) {
        const shortRoot = trees.get(ext.slice(0, 4));
        if (shortRoot) probe(str, m.index, shortRoot);
      }
      if (remaining === 0) break;
    }
  };

  if (newlineCands.length === 0) {
    for (const f of notes) {
      if (remaining === 0) break;
      scanStr(UTF8.decode(f.data));
    }
  } else {
    const full = notes.map((f) => UTF8.decode(f.data)).join("\n");
    if (remaining > 0) scanStr(full);
    for (const c of newlineCands) {
      if (full.includes(c.name) || full.includes(c.enc)) matched[c.idx] = 1;
    }
  }

  const out: T[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (matched[i] && cand) out.push(cand);
  }
  return out;
}
/**
 * Hidden folders and files (`.git`, `.github`, `.obsidian`, `.env`) and installed packages: never read. Nor are the
 * files where apps keep keys and sign-ins (`SECRET_FILE`: `credentials.csv`, `secrets.txt`), whatever names them.
 */
const LEFT_OUT = /(^|\/)(\.[^/]*|node_modules)(\/|$)/;

const tooLarge = () =>
  new ValidationError(
    "That repository holds too many notes to read from a link. Upload it as a .zip instead.",
    "wiki.github_too_large",
  );

/**
 * The Markdown notes at or below a GitHub link, and the files a note names (an image, a PDF), as a zip with paths
 * relative to the link: a file no note mentions never leaves the server. Nothing is saved: the app reviews it as it reviews a folder, then imports. A private
 * repository is read through the workspace's GitHub (the GitHub App's token for it, else the connection's) for who
 * edits any agent (`manage_agents`, as installing a skill from one asks); tokens never leave the server.
 */
export async function readGithubNotes(deps: GithubReadDeps, actorId: string, orgId: string, url: string) {
  const membership = await requirePermission(deps.db, actorId, orgId, "edit_wiki");
  const through = can(membership, "manage_agents") ? deps : { ...deps, github: undefined };
  const { target, zip: archive, files } = await linkedRepository(through, orgId, url);
  if (target.kind === "file") {
    const entry = files.get(target.path);
    if (!entry || !NOTE.test(target.path)) throw new ValidationError("Link a Markdown file, a folder or a repository");
    if (entry.size > WIKI_GITHUB_LIMITS.fileBytes) throw tooLarge();
    return zip([[target.path.split("/").pop() ?? target.path, inflateZipEntry(archive, entry)]]);
  }
  const base = trimSlashes(target.path);
  const prefix = base ? `${base}/` : "";
  const nameOf = (path: string) => path.split("/").pop() ?? path;
  const inside = [...files]
    .filter(([path]) => path.startsWith(prefix) && !LEFT_OUT.test(path.slice(prefix.length)))
    .filter(([path]) => !SECRET_FILE.test(nameOf(path)))
    .map(([path, entry]) => ({ path: path.slice(prefix.length), entry }));
  const notes = inside.filter((f) => NOTE.test(f.path));
  if (notes.length === 0) {
    throw new ValidationError("No Markdown notes in that link", "wiki.github_no_notes");
  }
  let total = notes.reduce((n, f) => n + f.entry.size, 0);
  if (notes.length > WIKI_GITHUB_LIMITS.notes || total > WIKI_GITHUB_LIMITS.bytes) throw tooLarge();
  const read = notes.map((f) => ({ path: f.path, data: inflateZipEntry(archive, f.entry) }));
  const eligible = inside.filter((f) => ATTACHMENT.test(f.path) && f.entry.size <= WIKI_GITHUB_LIMITS.fileBytes);
  // Only what a note names, while it fits, the smallest first: a note keeps its text without them.
  const attachments = findNamedAttachments(read, eligible, nameOf)
    .sort((a, b) => a.entry.size - b.entry.size)
    .filter((f) => {
      if (total + f.entry.size > WIKI_GITHUB_LIMITS.bytes) return false;
      total += f.entry.size;
      return true;
    });
  return zip([
    ...read.map((f): [string, Uint8Array] => [f.path, f.data]),
    ...attachments.map((f): [string, Uint8Array] => [f.path, inflateZipEntry(archive, f.entry)]),
  ]);
}
