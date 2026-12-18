/*
 * A ZIP written in the browser with no library: every file stored as it is (pictures, clips and Office files are
 * compressed already, so deflating them again only costs time), names in UTF-8 (bit 11), a CRC-32 per file. No zip64:
 * every count, size and offset fits the format's 16 and 32 bits, headers included, or `zipStore` refuses with a
 * `ZipLimitError` and the caller saves the files one by one.
 */

export interface ZipFile {
  path: string;
  data: Uint8Array;
  /** The file's time in the archive; now when absent. */
  modified?: Date;
}

/**
 * The most an archive written here may hold: files, the whole archive's bytes (data, headers and directory) and one
 * name's bytes. All ones (0xffff, 0xffffffff) means "read it in the zip64 record", so a count or an offset stops
 * one before it.
 */
export const ZIP_LIMITS = { files: 0xfffe, bytes: 0xffff_fffe, name: 0xffff } as const;

const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;

export type ZipLimit = "zip.too_many_files" | "zip.too_large" | "zip.name_too_long";

/** The files don't fit a ZIP written here: its `code` (also its message) says which limit. */
export class ZipLimitError extends Error {
  constructor(readonly code: ZipLimit) {
    super(code);
    this.name = "ZipLimitError";
  }
}

/** The whole archive's bytes: each file's data, its name twice and its two headers, and the end record. */
export function zipSize(files: readonly { path: string; size: number }[]): number {
  const encoder = new TextEncoder();
  return files.reduce(
    (n, f) => n + LOCAL_HEADER + CENTRAL_HEADER + 2 * encoder.encode(zipPath(f.path)).length + f.size,
    END_RECORD,
  );
}

/** The limit these files pass, or null when they fit one archive. */
export function zipLimit(files: readonly { path: string; size: number }[]): ZipLimit | null {
  if (files.length > ZIP_LIMITS.files) return "zip.too_many_files";
  const encoder = new TextEncoder();
  if (files.some((f) => encoder.encode(zipPath(f.path)).length > ZIP_LIMITS.name)) return "zip.name_too_long";
  return zipSize(files) > ZIP_LIMITS.bytes ? "zip.too_large" : null;
}

let table: Uint32Array | null = null;

/** CRC-32 (IEEE 802.3), the checksum every entry carries. */
export function crc32(data: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = (table[(crc ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A date as MS-DOS keeps it: two 16-bit words, two-second steps, from 1980. */
function dosTime(d: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** A path safe inside an archive: forward slashes, no leading slash, no `..` steps, no empty parts. */
export function zipPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
}

/** The archive's bytes. Throws a `ZipLimitError` past `ZIP_LIMITS`, before it writes anything. */
export function zipStore(files: readonly ZipFile[]): Uint8Array {
  const over = zipLimit(files.map((f) => ({ path: f.path, size: f.data.length })));
  if (over) throw new ZipLimitError(over);
  const encoder = new TextEncoder();
  const now = new Date();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(zipPath(file.path));
    const crc = crc32(file.data);
    const { time, date } = dosTime(file.modified ?? now);
    const local = new Uint8Array(LOCAL_HEADER + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, file.data.length, true);
    lv.setUint32(22, file.data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, LOCAL_HEADER);
    const central = new Uint8Array(CENTRAL_HEADER + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, file.data.length, true);
    cv.setUint32(24, file.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, CENTRAL_HEADER);
    locals.push(local, file.data);
    centrals.push(central);
    offset += local.length + file.data.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(END_RECORD);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
