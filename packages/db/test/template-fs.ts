import { MemoryFS } from "@electric-sql/pglite";

/** Where PGlite keeps its data directory inside its own filesystem. */
const DATA_DIR = "/pglite/data";
const BLOCK = 512;

export interface TemplateEntry {
  /** From the data directory, with no slash at either end. */
  path: string;
  /** Null for a folder. */
  data: Uint8Array | null;
}

/** Reads a NUL-terminated ASCII tar header field without allocating a TextDecoder. */
function parseAsciiZ(buf: Uint8Array, from: number, length: number): string {
  let end = from;
  const limit = from + length;
  while (end < limit && buf[end] !== 0) end++;
  let out = "";
  for (let i = from; i < end; i++) out += String.fromCharCode(buf[i] as number);
  return out;
}

/** Parses an octal ASCII tar size field directly from header bytes. */
function parseOctal(buf: Uint8Array, from: number, length: number): number {
  let value = 0;
  let started = false;
  const limit = from + length;
  for (let i = from; i < limit; i++) {
    const c = buf[i] as number;
    if (c >= 48 && c <= 55) {
      value = value * 8 + (c - 48);
      started = true;
    } else if (c === 0 || (started && c === 32)) {
      break;
    }
  }
  return value;
}

/** The files of a data directory PGlite dumped (`dumpDataDir("none")`: a plain tar), read in place, with no copy. */
export function templateEntries(dump: Uint8Array): TemplateEntry[] {
  // A plain view, never a Buffer: the filesystem copies a file with `slice`, which on a Buffer copies nothing, and
  // every database of the process would write to the same bytes.
  const tar = new Uint8Array(dump.buffer, dump.byteOffset, dump.byteLength);
  const entries: TemplateEntry[] = [];
  let hasPgVersion = false;
  for (let at = 0; at + BLOCK <= tar.length; ) {
    if (tar[at] === 0) break;
    const nameStart = at;
    let nameEnd = at;
    const nameLimit = at + 100;
    while (nameEnd < nameLimit && tar[nameEnd] !== 0) nameEnd++;
    if (nameEnd === at) break;
    let trimmedStart = nameStart;
    let trimmedEnd = nameEnd;
    while (trimmedStart < trimmedEnd && tar[trimmedStart] === 47 /* / */) trimmedStart++;
    while (trimmedEnd > trimmedStart && tar[trimmedEnd - 1] === 47 /* / */) trimmedEnd--;
    let path = "";
    for (let i = trimmedStart; i < trimmedEnd; i++) path += String.fromCharCode(tar[i] as number);

    const size = parseOctal(tar, at + 124, 12);
    const kind = tar[at + 156] ?? 0;
    const start = at + BLOCK;
    if (kind !== 53 /* '5' */ && kind !== 48 /* '0' */ && kind !== 0) {
      const rawName = parseAsciiZ(tar, at, 100);
      throw new Error(`Unexpected entry in the template: ${rawName} (${String.fromCharCode(kind)})`);
    }
    if (start + size > tar.length) {
      const rawName = parseAsciiZ(tar, at, 100);
      throw new Error(`The template ends inside ${rawName}`);
    }
    if (path === "PG_VERSION") hasPgVersion = true;
    entries.push({
      path,
      data: kind === 53 ? null : tar.subarray(start, start + size),
    });
    at = start + ((size + 511) & ~511);
  }
  if (!hasPgVersion) throw new Error("The template has no PG_VERSION");
  return entries;
}

interface MemfsNode {
  contents?: Record<string, MemfsNode> | Uint8Array;
  usedBytes?: number;
}

interface EmscriptenFs {
  analyzePath(path: string): { exists: boolean };
  mkdirTree(path: string): void;
  writeFile(path: string, data: Uint8Array): void;
  lookupPath?: (path: string) => { node: MemfsNode };
  filesystems?: {
    MEMFS?: {
      createNode?: (parent: MemfsNode, name: string, mode: number, dev: number) => MemfsNode;
    };
  };
}

/**
 * An in-memory filesystem that starts with a data directory in it. PGlite's own `loadDataDir` reads the 76 MB tar again
 * for every database and looks up each part of each of its 3,000 paths: more than half of what opening a test
 * database cost, and most backend tests open one. Here the tar is read once per process and hydrated directly into
 * Emscripten MEMFS nodes (falling back to `fs.writeFile` if MEMFS internals are absent).
 */
export class TemplateFS extends MemoryFS {
  readonly #entries: TemplateEntry[];

  constructor(entries: TemplateEntry[]) {
    super();
    this.#entries = entries;
  }

  /** PGlite asks for what is stored before it looks for a database: it finds this one and starts it. */
  override async initialSyncFs(): Promise<void> {
    const fs = this.pg?.Module.FS as EmscriptenFs | undefined;
    if (!fs) throw new Error("PGlite has no filesystem yet");
    const createNode = fs.filesystems?.MEMFS?.createNode;
    if (!createNode || !fs.lookupPath) {
      const made = new Set<string>();
      const folder = (path: string) => {
        if (made.has(path)) return;
        if (!fs.analyzePath(path).exists) fs.mkdirTree(path);
        made.add(path);
      };
      folder(DATA_DIR);
      for (const { path, data } of this.#entries) {
        const full = `${DATA_DIR}/${path}`;
        if (data === null) folder(full);
        else {
          folder(full.slice(0, full.lastIndexOf("/")));
          // A copy: each database writes to its own.
          fs.writeFile(full, data);
        }
      }
      return;
    }

    if (!fs.analyzePath(DATA_DIR).exists) fs.mkdirTree(DATA_DIR);
    const rootNode = fs.lookupPath(DATA_DIR).node;
    const dirs = new Map<string, MemfsNode>([["", rootNode]]);

    const ensureDir = (rel: string): MemfsNode => {
      let node = dirs.get(rel);
      if (node) return node;
      const slash = rel.lastIndexOf("/");
      const parentRel = slash < 0 ? "" : rel.slice(0, slash);
      const name = slash < 0 ? rel : rel.slice(slash + 1);
      const parent = ensureDir(parentRel);
      const children = parent.contents as Record<string, MemfsNode> | undefined;
      node = children?.[name] ?? createNode(parent, name, 0o40777, 0);
      dirs.set(rel, node);
      return node;
    };

    for (let i = 0; i < this.#entries.length; i++) {
      const { path: rel, data } = this.#entries[i] as TemplateEntry;
      if (data === null) {
        if (rel) ensureDir(rel);
      } else {
        const slash = rel.lastIndexOf("/");
        const parentRel = slash < 0 ? "" : rel.slice(0, slash);
        const name = slash < 0 ? rel : rel.slice(slash + 1);
        const parent = ensureDir(parentRel);
        const children = parent.contents as Record<string, MemfsNode> | undefined;
        const node = children?.[name] ?? createNode(parent, name, 0o100666, 0);
        // Copy bytes so each database mutates its own buffer independently.
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        node.contents = copy;
        node.usedBytes = copy.byteLength;
      }
    }
  }
}
