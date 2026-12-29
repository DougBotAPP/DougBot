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

/** The files of a data directory PGlite dumped (`dumpDataDir("none")`: a plain tar), read in place, with no copy. */
export function templateEntries(dump: Uint8Array): TemplateEntry[] {
  // A plain view, never a Buffer: the filesystem copies a file with `slice`, which on a Buffer copies nothing, and
  // every database of the process would write to the same bytes.
  const tar = new Uint8Array(dump.buffer, dump.byteOffset, dump.byteLength);
  const text = new TextDecoder();
  const field = (from: number, length: number) =>
    text.decode(tar.subarray(from, from + length)).split("\0", 1)[0] ?? "";
  const entries: TemplateEntry[] = [];
  for (let at = 0; at + BLOCK <= tar.length; ) {
    const name = field(at, 100);
    if (!name) break;
    const octal = field(at + 124, 12).trim();
    if (!/^[0-7]+$/.test(octal)) throw new Error(`Invalid template size for ${name}`);
    const size = Number.parseInt(octal, 8);
    const kind = String.fromCharCode(tar[at + 156] ?? 0);
    const start = at + BLOCK;
    if (kind !== "5" && kind !== "0" && kind !== "\0")
      throw new Error(`Unexpected entry in the template: ${name} (${kind})`);
    if (start + size > tar.length) throw new Error(`The template ends inside ${name}`);
    entries.push({
      path: name.replace(/^\/+|\/+$/g, ""),
      data: kind === "5" ? null : tar.subarray(start, start + size),
    });
    at = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!entries.some((e) => e.path === "PG_VERSION")) throw new Error("The template has no PG_VERSION");
  return entries;
}

/**
 * An in-memory filesystem that starts with a data directory in it. PGlite's own `loadDataDir` reads the 76 MB tar again
 * for every database and looks up each part of each of its 3,000 paths: more than half of what opening a test
 * database cost, and most backend tests open one. Here the tar is read once per process and each folder made once.
 */
export class TemplateFS extends MemoryFS {
  readonly #entries: TemplateEntry[];

  constructor(entries: TemplateEntry[]) {
    super();
    this.#entries = entries;
  }

  /** PGlite asks for what is stored before it looks for a database: it finds this one and starts it. */
  override async initialSyncFs(): Promise<void> {
    const fs = this.pg?.Module.FS;
    if (!fs) throw new Error("PGlite has no filesystem yet");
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
  }
}
