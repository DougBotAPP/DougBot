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

const encoder = new TextEncoder();

/** The whole archive's bytes: each file's data, its name twice and its two headers, and the end record. */
export function zipSize(files: readonly { path: string; size: number }[]): number {
  return files.reduce(
    (n, f) => n + LOCAL_HEADER + CENTRAL_HEADER + 2 * encoder.encode(zipPath(f.path)).length + f.size,
    END_RECORD,
  );
}

/** The limit these files pass, or null when they fit one archive. */
export function zipLimit(files: readonly { path: string; size: number }[]): ZipLimit | null {
  if (files.length > ZIP_LIMITS.files) return "zip.too_many_files";
  if (files.some((f) => encoder.encode(zipPath(f.path)).length > ZIP_LIMITS.name)) return "zip.name_too_long";
  return zipSize(files) > ZIP_LIMITS.bytes ? "zip.too_large" : null;
}

const bunCrc32: ((data: Uint8Array) => number) | null =
  typeof globalThis !== "undefined"
    ? ((globalThis as { Bun?: { hash?: { crc32?: (data: Uint8Array) => number } } }).Bun?.hash?.crc32 ?? null)
    : null;

let tables: Uint32Array | null = null;

function crc32Tables(): Uint32Array {
  if (tables) return tables;
  const t = new Uint32Array(2048);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  for (let k = 1; k < 8; k++) {
    const prevBase = (k - 1) * 256;
    const base = k * 256;
    for (let n = 0; n < 256; n++) {
      const prev = t[prevBase + n] as number;
      t[base + n] = ((t[prev & 0xff] as number) ^ (prev >>> 8)) >>> 0;
    }
  }
  tables = t;
  return t;
}

/** CRC-32 (IEEE 802.3), the checksum every entry carries. Uses hardware CRC-32 on Bun and slice-by-8 elsewhere. */
export function crc32(data: Uint8Array): number {
  if (bunCrc32) return bunCrc32(data) >>> 0;
  const t = crc32Tables();
  let crc = 0xffffffff;
  let i = 0;
  const len = data.length;
  const end8 = len - 7;
  while (i < end8) {
    const lo =
      (crc ^
        ((data[i] as number) |
          ((data[i + 1] as number) << 8) |
          ((data[i + 2] as number) << 16) |
          ((data[i + 3] as number) << 24))) >>>
      0;
    const hi =
      ((data[i + 4] as number) |
        ((data[i + 5] as number) << 8) |
        ((data[i + 6] as number) << 16) |
        ((data[i + 7] as number) << 24)) >>>
      0;
    crc =
      ((t[1792 + (lo & 0xff)] as number) ^
        (t[1536 + ((lo >>> 8) & 0xff)] as number) ^
        (t[1280 + ((lo >>> 16) & 0xff)] as number) ^
        (t[1024 + (lo >>> 24)] as number) ^
        (t[768 + (hi & 0xff)] as number) ^
        (t[512 + ((hi >>> 8) & 0xff)] as number) ^
        (t[256 + ((hi >>> 16) & 0xff)] as number) ^
        (t[hi >>> 24] as number)) >>>
      0;
    i += 8;
  }
  while (i < len) {
    crc = ((t[(crc ^ (data[i] as number)) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
    i++;
  }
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
  if (files.length > ZIP_LIMITS.files) throw new ZipLimitError("zip.too_many_files");
  const names = new Array<Uint8Array>(files.length);
  let totalBytes = END_RECORD;
  let centralSize = 0;
  let offset = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i] as ZipFile;
    const name = encoder.encode(zipPath(file.path));
    if (name.length > ZIP_LIMITS.name) throw new ZipLimitError("zip.name_too_long");
    names[i] = name;
    totalBytes += LOCAL_HEADER + CENTRAL_HEADER + 2 * name.length + file.data.length;
    centralSize += CENTRAL_HEADER + name.length;
    offset += LOCAL_HEADER + name.length + file.data.length;
  }
  if (totalBytes > ZIP_LIMITS.bytes) throw new ZipLimitError("zip.too_large");
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  const now = new Date();
  let localAt = 0;
  let centralAt = offset;
  for (let i = 0; i < files.length; i++) {
    const file = files[i] as ZipFile;
    const name = names[i] as Uint8Array;
    const crc = crc32(file.data);
    const { time, date } = dosTime(file.modified ?? now);
    view.setUint32(localAt, 0x04034b50, true);
    view.setUint16(localAt + 4, 20, true); // version needed
    view.setUint16(localAt + 6, 0x0800, true); // UTF-8 names
    view.setUint16(localAt + 8, 0, true); // stored
    view.setUint16(localAt + 10, time, true);
    view.setUint16(localAt + 12, date, true);
    view.setUint32(localAt + 14, crc, true);
    view.setUint32(localAt + 18, file.data.length, true);
    view.setUint32(localAt + 22, file.data.length, true);
    view.setUint16(localAt + 26, name.length, true);
    view.setUint16(localAt + 28, 0, true);
    out.set(name, localAt + LOCAL_HEADER);
    out.set(file.data, localAt + LOCAL_HEADER + name.length);
    view.setUint32(centralAt, 0x02014b50, true);
    view.setUint16(centralAt + 4, 20, true); // made by
    view.setUint16(centralAt + 6, 20, true); // version needed
    view.setUint16(centralAt + 8, 0x0800, true);
    view.setUint16(centralAt + 10, 0, true);
    view.setUint16(centralAt + 12, time, true);
    view.setUint16(centralAt + 14, date, true);
    view.setUint32(centralAt + 16, crc, true);
    view.setUint32(centralAt + 20, file.data.length, true);
    view.setUint32(centralAt + 24, file.data.length, true);
    view.setUint16(centralAt + 28, name.length, true);
    view.setUint32(centralAt + 42, localAt, true);
    out.set(name, centralAt + CENTRAL_HEADER);
    localAt += LOCAL_HEADER + name.length + file.data.length;
    centralAt += CENTRAL_HEADER + name.length;
  }
  view.setUint32(centralAt, 0x06054b50, true);
  view.setUint16(centralAt + 8, files.length, true);
  view.setUint16(centralAt + 10, files.length, true);
  view.setUint32(centralAt + 12, centralSize, true);
  view.setUint32(centralAt + 16, offset, true);
  return out;
}
