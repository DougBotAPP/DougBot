import type { Stats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import * as zlib from "node:zlib";
import { deflateRawSync } from "node:zlib";
import { inBrowserProfile } from "@dougbot/adapters/command-policy";
import { RunnerError } from "./errors";
import { isInside } from "./paths";

/** Classic zip limits (we don't write zip64). */
export const ZIP_MAX_ENTRIES = 65_535;
export const ZIP_MAX_BYTES = 0xffff_ffff;

/** Already-compressed formats where raw deflate rarely shrinks the payload; storing directly avoids wasted CPU. */
const ALREADY_COMPRESSED_EXTS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".mp4",
  ".mov",
  ".webm",
  ".mp3",
  ".m4a",
  ".ogg",
  ".opus",
  ".zip",
  ".gz",
  ".zst",
  ".br",
  ".woff2",
  ".pdf",
]);

function isAlreadyCompressed(name: string): boolean {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || name.indexOf("/", dot) >= 0) return false;
  return ALREADY_COMPRESSED_EXTS.has(name.slice(dot).toLowerCase());
}

const nativeCrc32 = (zlib as { crc32?: (data: Uint8Array, value?: number) => number }).crc32;
let crcTable: Uint32Array | null = null;

function fallbackCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/** CRC-32 (IEEE, as zip uses it). Pass the previous value to continue a running checksum. */
export function crc32(data: Uint8Array, previous = 0): number {
  if (typeof nativeCrc32 === "function") return nativeCrc32(data, previous) >>> 0;
  const table = fallbackCrcTable();
  let crc = ~previous >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = (table[(crc ^ (data[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  }
  return ~crc >>> 0;
}

/** MS-DOS date and time (local time, 2-second steps, from 1980). */
export function dosDateTime(date: Date): { time: number; date: number } {
  const year = date.getFullYear();
  if (year < 1980) return { time: 0, date: (1 << 5) | 1 };
  const y = Math.min(year, 2107) - 1980;
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: (y << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

interface CentralEntry {
  name: Uint8Array;
  method: number;
  time: number;
  date: number;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
  isDir: boolean;
}

const tooLarge = (message: string) => new RunnerError("too_large", message);

/**
 * A minimal in-memory zip writer: local headers, central directory and end
 * record; deflate per entry (stored when deflate doesn't shrink it); UTF-8
 * names (flag bit 11). Throws `too_large` as soon as the archive would pass
 * `maxBytes` or the classic zip limits.
 */
export class ZipWriter {
  private readonly chunks: Uint8Array[] = [];
  private readonly central: CentralEntry[] = [];
  private offset = 0;
  private centralBytes = 0;
  private readonly encoder = new TextEncoder();

  constructor(private readonly maxBytes: number = ZIP_MAX_BYTES) {}

  get size() {
    return this.offset;
  }

  get entries() {
    return this.central.length;
  }

  addDirectory(name: string, mtime = new Date()) {
    const clean = name.endsWith("/") ? name : `${name}/`;
    this.add(clean, new Uint8Array(0), mtime, true);
  }

  addFile(name: string, data: Uint8Array, mtime = new Date()) {
    this.add(name, data, mtime, false);
  }

  private add(name: string, data: Uint8Array, mtime: Date, isDir: boolean) {
    if (this.central.length + 1 > ZIP_MAX_ENTRIES) throw tooLarge(`Too many files to zip (max ${ZIP_MAX_ENTRIES})`);
    if (data.byteLength >= ZIP_MAX_BYTES) throw tooLarge("A file is too large to zip (max 4 GB)");
    const nameBytes = this.encoder.encode(name);
    if (nameBytes.length > 0xffff) throw new RunnerError("bad_request", "A file name is too long to zip");
    const crc = crc32(data);
    let method = 0;
    let body = data;
    if (data.byteLength > 0 && !isAlreadyCompressed(name)) {
      const deflated = deflateRawSync(data);
      if (deflated.byteLength < data.byteLength) {
        method = 8;
        body = new Uint8Array(deflated.buffer, deflated.byteOffset, deflated.byteLength);
      }
    }
    const { time, date } = dosDateTime(mtime);
    const header = new Uint8Array(30 + nameBytes.length);
    const v = new DataView(header.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true); // version needed: 2.0
    v.setUint16(6, 0x0800, true); // UTF-8 names
    v.setUint16(8, method, true);
    v.setUint16(10, time, true);
    v.setUint16(12, date, true);
    v.setUint32(14, crc, true);
    v.setUint32(18, body.byteLength, true);
    v.setUint32(22, data.byteLength, true);
    v.setUint16(26, nameBytes.length, true);
    v.setUint16(28, 0, true);
    header.set(nameBytes, 30);
    const entryCentral = 46 + nameBytes.length;
    // Room for this entry, its central record (46 + name) and the end record (22).
    const projected = this.offset + header.byteLength + body.byteLength + this.centralBytes + entryCentral + 22;
    if (projected > this.maxBytes) throw tooLarge(`The zip is larger than the limit (${this.maxBytes} bytes)`);
    if (projected > ZIP_MAX_BYTES) throw tooLarge("The zip would pass 4 GB");
    this.central.push({
      name: nameBytes,
      method,
      time,
      date,
      crc,
      compressed: body.byteLength,
      size: data.byteLength,
      offset: this.offset,
      isDir,
    });
    this.centralBytes += entryCentral;
    this.chunks.push(header, body);
    this.offset += header.byteLength + body.byteLength;
  }

  /** The finished archive. */
  finish(): Uint8Array {
    const cdStart = this.offset;
    const parts: Uint8Array[] = [...this.chunks];
    for (const e of this.central) {
      const rec = new Uint8Array(46 + e.name.length);
      const v = new DataView(rec.buffer);
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, 20, true); // made by: 2.0, MS-DOS attributes
      v.setUint16(6, 20, true);
      v.setUint16(8, 0x0800, true);
      v.setUint16(10, e.method, true);
      v.setUint16(12, e.time, true);
      v.setUint16(14, e.date, true);
      v.setUint32(16, e.crc, true);
      v.setUint32(20, e.compressed, true);
      v.setUint32(24, e.size, true);
      v.setUint16(28, e.name.length, true);
      v.setUint16(30, 0, true); // extra
      v.setUint16(32, 0, true); // comment
      v.setUint16(34, 0, true); // disk
      v.setUint16(36, 0, true); // internal attributes
      v.setUint32(38, e.isDir ? 0x10 : 0, true); // external: MS-DOS directory bit
      v.setUint32(42, e.offset, true);
      rec.set(e.name, 46);
      parts.push(rec);
    }
    const cdSize = this.centralBytes;
    const end = new Uint8Array(22);
    const v = new DataView(end.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(4, 0, true);
    v.setUint16(6, 0, true);
    v.setUint16(8, this.central.length, true);
    v.setUint16(10, this.central.length, true);
    v.setUint32(12, cdSize, true);
    v.setUint32(16, cdStart, true);
    v.setUint16(20, 0, true);
    parts.push(end);
    const total = cdStart + cdSize + 22;
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.byteLength;
    }
    return out;
  }
}

const ZIP_PREFETCH_CONCURRENCY = 16;
const ZIP_PREFETCH_MAX_BYTES = 32 * 1024 * 1024;

type WalkEntry =
  | { kind: "dir"; name: string; mtime: Date }
  | { kind: "file"; name: string; abs: string; mtime: Date; size: number };

type PrefetchedEntry =
  | { kind: "dir"; name: string; mtime: Date }
  | { kind: "over_max_read" }
  | {
      kind: "file";
      name: string;
      mtime: Date;
      size: number;
      data: Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: unknown }>;
    };

/**
 * Zips a folder (its contents under `<prefix>/`). Symlinks are skipped, and so
 * is an agent browser's profile (its logins never leave the computer), and
 * whatever `skip` names.
 * Stops with `too_large` once the archive passes `maxBytes`, and refuses to
 * read more than `maxReadBytes` of uncompressed data.
 */
export async function zipFolder(
  dir: string,
  opts: {
    prefix: string;
    maxBytes: number;
    maxReadBytes?: number;
    workspaceReal?: string;
    skip?: (abs: string) => boolean;
  },
): Promise<Uint8Array> {
  const zip = new ZipWriter(opts.maxBytes);
  const maxRead = Math.min(opts.maxReadBytes ?? Math.max(opts.maxBytes * 20, 64 * 1024 * 1024), ZIP_MAX_BYTES - 1);
  let read = 0;
  const prefix = opts.prefix.replace(/\/+$/, "");

  async function* walkEntries(abs: string, rel: string): AsyncGenerator<WalkEntry> {
    const items = await readdir(abs, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const eligible: { isDir: boolean; childAbs: string; childRel: string; name: string }[] = [];
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      const childAbs = path.join(abs, item.name);
      if (opts.skip?.(childAbs)) continue;
      if (opts.workspaceReal && !isInside(opts.workspaceReal, childAbs)) continue;
      const isDir = item.isDirectory();
      const isFile = !isDir && item.isFile();
      if (!isDir && !isFile) continue;
      if (isDir && inBrowserProfile(childAbs)) continue;
      const childRel = rel ? `${rel}/${item.name}` : item.name;
      const name = prefix ? `${prefix}/${childRel}` : childRel;
      eligible.push({ isDir, childAbs, childRel, name });
    }
    for (let i = 0; i < eligible.length; i += ZIP_PREFETCH_CONCURRENCY) {
      const batch = eligible.slice(i, i + ZIP_PREFETCH_CONCURRENCY);
      const stats = await Promise.all(batch.map((e) => stat(e.childAbs)));
      for (let k = 0; k < batch.length; k++) {
        const entry = batch[k] as (typeof batch)[number];
        const st = stats[k] as Stats;
        if (entry.isDir) {
          yield { kind: "dir", name: entry.name, mtime: st.mtime };
          yield* walkEntries(entry.childAbs, entry.childRel);
        } else {
          yield { kind: "file", name: entry.name, abs: entry.childAbs, mtime: st.mtime, size: st.size };
        }
      }
    }
  }

  if (prefix) zip.addDirectory(prefix, (await stat(dir)).mtime);

  const iter = walkEntries(dir, "");
  const queue: (PrefetchedEntry | undefined)[] = [];
  let head = 0;
  let inFlightFiles = 0;
  let inFlightBytes = 0;
  let done = false;

  const fill = async () => {
    while (
      !done &&
      inFlightFiles < ZIP_PREFETCH_CONCURRENCY &&
      queue.length - head < ZIP_PREFETCH_CONCURRENCY * 2 &&
      (inFlightFiles === 0 || inFlightBytes < ZIP_PREFETCH_MAX_BYTES)
    ) {
      const next = await iter.next();
      if (next.done) {
        done = true;
        break;
      }
      const entry = next.value;
      if (entry.kind === "dir") {
        queue.push(entry);
        continue;
      }
      read += entry.size;
      if (read > maxRead) {
        queue.push({ kind: "over_max_read" });
        done = true;
        break;
      }
      inFlightFiles++;
      inFlightBytes += entry.size;
      const data = readFile(entry.abs).then(
        (bytes) => ({ ok: true as const, bytes }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      queue.push({ kind: "file", name: entry.name, mtime: entry.mtime, size: entry.size, data });
    }
  };

  try {
    await fill();
    while (head < queue.length) {
      const item = queue[head] as PrefetchedEntry;
      queue[head] = undefined;
      head++;
      if (head >= 64 && head * 2 >= queue.length) {
        queue.splice(0, head);
        head = 0;
      }
      if (item.kind === "dir") {
        zip.addDirectory(item.name, item.mtime);
      } else if (item.kind === "over_max_read") {
        throw tooLarge("The folder is too large to zip");
      } else {
        const res = await item.data;
        inFlightFiles--;
        inFlightBytes -= item.size;
        if (!res.ok) throw res.error;
        zip.addFile(item.name, res.bytes, item.mtime);
      }
      if (!done) await fill();
    }
  } finally {
    await iter.return?.(undefined).catch(() => undefined);
  }
  return zip.finish();
}
