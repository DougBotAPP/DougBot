import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpooledFile } from "@dougbot/engine";

/**
 * A `multipart/form-data` upload read as it arrives: the file part goes to a file on this server's disk, counted and
 * hashed on the way, so a conversation's file of up to 2 GB never sits whole in memory (ADR 0025, 2026-11-14). The
 * other fields are short text, held to `fieldBytes` all together.
 */
export type DiskSpooledFile = Extract<SpooledFile, { path: string }>;

export interface StreamedUpload<F extends SpooledFile = DiskSpooledFile> {
  fields: Record<string, string>;
  file: (F & { name: string; contentType: string | null }) | null;
  /** Removes the file on disk: call it once the upload is stored (or refused). */
  discard(): Promise<void>;
}

/** Default threshold for keeping small uploads in memory instead of spooling to a temp folder on disk. */
export const IN_MEMORY_UPLOAD_BYTES = 4 * 1024 * 1024;

export class UploadTooLarge extends Error {
  constructor() {
    super("the upload is too large");
  }
}

export class BadUpload extends Error {}

/** The first bytes of a file kept beside the copy on disk: enough for a picture's size and a short text. */
const HEAD_BYTES = 1024 * 1024;
/** Flush threshold when streaming large files to disk (avoid flushing every tiny network chunk). */
const DISK_FLUSH_BYTES = 1024 * 1024;
const HEADER_BYTES = 16 * 1024;

const CRLF = Buffer.from("\r\n");
const HEADERS_END = Buffer.from("\r\n\r\n");

function boundaryOf(contentType: string | undefined | null) {
  const m = /^multipart\/form-data\s*;.*?boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType ?? "");
  const b = m?.[1] ?? m?.[2];
  if (!b || b.length > 200) throw new BadUpload("send the file as multipart/form-data");
  return b;
}

/** A part's `Content-Disposition` name and file name, and its type. */
function partHeaders(raw: string) {
  let name: string | null = null;
  let filename: string | null = null;
  let contentType: string | null = null;
  for (const line of raw.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "content-type") contentType = value;
    if (key !== "content-disposition") continue;
    // `filename*=UTF-8''…` (RFC 5987) wins over `filename="…"`, as browsers send the plain one too.
    const star = /;\s*filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]*)/.exec(value)?.[1];
    const plain = /;\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/.exec(value);
    const named = /;\s*name\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/.exec(value);
    name = (named?.[1] ?? named?.[2] ?? "").replace(/\\(.)/g, "$1") || null;
    if (star !== undefined) {
      try {
        filename = decodeURIComponent(star);
      } catch {
        filename = star;
      }
    } else if (plain) {
      filename = (plain[1] ?? plain[2] ?? "").replace(/\\(.)/g, "$1");
    }
  }
  return { name, filename, contentType };
}

const sha256Hex = (bytes: Uint8Array) => {
  const h = new Bun.CryptoHasher("sha256");
  h.update(bytes);
  return h.digest("hex");
};

/**
 * Synchronous zero-copy multipart parser for requests whose full body fits in memory (`content-length <= limit`):
 * avoids `ReadableStream` chunk loops and repeated `Buffer.concat` copies on typical chat attachments.
 */
function parseMultipartBuffer(
  raw: Buffer,
  boundary: string,
  options: {
    fileField: string;
    maxFiles: number;
    maxFileBytes: number;
    maxTotalBytes: number;
    fieldBytes: number;
  },
): { fields: Record<string, string>; files: (SpooledFile & { name: string; contentType: string | null })[] } {
  const opening = Buffer.from(`--${boundary}`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const fields: Record<string, string> = {};
  const files: (SpooledFile & { name: string; contentType: string | null })[] = [];
  let fieldBytes = 0;
  let totalFileBytes = 0;

  let pos = raw.indexOf(opening);
  if (pos < 0) throw new BadUpload("the upload ended before its last part");
  pos += opening.length;

  for (;;) {
    if (pos + 2 > raw.length) throw new BadUpload("the upload ended before its last part");
    if (raw[pos] === 0x2d && raw[pos + 1] === 0x2d) break;
    const crlf = raw.indexOf(CRLF, pos);
    if (crlf < 0 || crlf - pos > 256) throw new BadUpload("the upload's parts are malformed");
    pos = crlf + 2;

    const headerEnd = raw.indexOf(HEADERS_END, pos);
    if (headerEnd < 0 || headerEnd - pos > HEADER_BYTES) throw new BadUpload("the upload's parts are malformed");
    const h = partHeaders(raw.subarray(pos, headerEnd).toString("utf8"));
    const bodyStart = headerEnd + HEADERS_END.length;

    const nextDelim = raw.indexOf(delimiter, bodyStart);
    if (nextDelim < 0) throw new BadUpload("the upload ended before its last part");
    const slice = raw.subarray(bodyStart, nextDelim);
    pos = nextDelim + delimiter.length;

    if (h.name && h.filename === null) {
      fieldBytes += slice.length;
      if (fieldBytes > options.fieldBytes) throw new UploadTooLarge();
      fields[h.name] = slice.toString("utf8");
    } else if (
      (h.name === options.fileField || (options.maxFiles > 1 && h.name === `${options.fileField}s`)) &&
      h.filename !== null
    ) {
      if (files.length >= options.maxFiles) {
        if (options.maxFiles === 1) continue;
        throw new BadUpload(`at most ${options.maxFiles} files per batch`);
      }
      if (slice.length > options.maxFileBytes) throw new UploadTooLarge();
      totalFileBytes += slice.length;
      if (totalFileBytes > options.maxTotalBytes) throw new UploadTooLarge();
      const bytes = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
      files.push({
        name: h.filename,
        contentType: h.contentType,
        bytes,
        size: bytes.byteLength,
        sha256: sha256Hex(bytes),
        head: bytes.byteLength <= HEAD_BYTES ? bytes : bytes.subarray(0, HEAD_BYTES),
      });
    }
  }
  return { fields, files };
}

/**
 * Reads `request`'s multipart body. The part named `fileField` (the first, if sent twice) goes to memory up to
 * `inMemoryMaxBytes` (default 0: always on disk) and spills to disk past that, at most `maxFileBytes` of it; past
 * that, or past `fieldBytes` of other fields, it throws `UploadTooLarge` and keeps nothing.
 */
export function readStreamedUpload(
  request: Request,
  options: { maxFileBytes: number; fieldBytes: number; fileField?: string; inMemoryMaxBytes?: undefined },
): Promise<StreamedUpload<DiskSpooledFile>>;
export function readStreamedUpload(
  request: Request,
  options: { maxFileBytes: number; fieldBytes: number; fileField?: string; inMemoryMaxBytes: number },
): Promise<StreamedUpload<SpooledFile>>;
export async function readStreamedUpload(
  request: Request,
  options: { maxFileBytes: number; fieldBytes: number; fileField?: string; inMemoryMaxBytes?: number },
): Promise<StreamedUpload<SpooledFile>> {
  const fileField = options.fileField ?? "file";
  const inMemoryLimit = options.inMemoryMaxBytes ?? 0;
  const boundary = boundaryOf(request.headers.get("content-type"));
  const rawLength = request.headers.get("content-length");
  const length = rawLength !== null && rawLength.trim() !== "" ? Number(rawLength) : Number.NaN;
  if (Number.isFinite(length) && length > options.maxFileBytes + options.fieldBytes) throw new UploadTooLarge();
  if (!request.body) throw new BadUpload("send the file in the field file");
  if (inMemoryLimit > 0 && Number.isFinite(length) && length > 0 && length <= inMemoryLimit) {
    const raw = Buffer.from(await request.arrayBuffer());
    const parsed = parseMultipartBuffer(raw, boundary, {
      fileField,
      maxFiles: 1,
      maxFileBytes: options.maxFileBytes,
      maxTotalBytes: options.maxFileBytes,
      fieldBytes: options.fieldBytes,
    });
    return { fields: parsed.fields, file: parsed.files[0] ?? null, discard: async () => {} };
  }

  const opening = Buffer.from(`--${boundary}`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const fields: Record<string, string> = {};
  let fieldBytes = 0;
  let dir: string | null = null;
  let file: StreamedUpload<SpooledFile>["file"] = null;
  const discard = async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  };

  // The part being read: a field's bytes in memory, or the file (in memory until `inMemoryLimit`, then on disk).
  type Part =
    | { kind: "field"; name: string; chunks: Buffer[] }
    | {
        kind: "file";
        sink: ReturnType<ReturnType<typeof Bun.file>["writer"]> | null;
        chunks: Buffer[];
        unflushed: number;
        hash: ReturnType<typeof createHash>;
        size: number;
        head: Buffer[];
        headSize: number;
        name: string;
        contentType: string | null;
        path: string | null;
      }
    | { kind: "skip" };
  let part: Part | null = null;
  type State = "preamble" | "headers" | "body" | "after" | "done";
  let state = "preamble" as State;
  let pending: Buffer = Buffer.alloc(0);

  const openDiskSink = async (p: Extract<Part, { kind: "file" }>) => {
    dir = await mkdtemp(join(tmpdir(), "dougbot-upload-"));
    const path = join(dir, "file");
    const sink = Bun.file(path).writer({ highWaterMark: DISK_FLUSH_BYTES });
    p.path = path;
    p.sink = sink;
    if (p.chunks.length > 0) {
      for (const c of p.chunks) {
        sink.write(c);
        p.unflushed += c.length;
      }
      p.chunks.length = 0;
      if (p.unflushed >= DISK_FLUSH_BYTES) {
        await sink.flush();
        p.unflushed = 0;
      }
    }
  };

  const write = async (bytes: Buffer) => {
    if (bytes.length === 0 || !part) return;
    if (part.kind === "skip") return;
    if (part.kind === "field") {
      fieldBytes += bytes.length;
      if (fieldBytes > options.fieldBytes) throw new UploadTooLarge();
      part.chunks.push(bytes);
      return;
    }
    part.size += bytes.length;
    if (part.size > options.maxFileBytes) throw new UploadTooLarge();
    part.hash.update(bytes);
    if (part.sink === null) {
      if (part.size <= inMemoryLimit) {
        part.chunks.push(bytes);
        return;
      }
      // Spilling past `inMemoryLimit`: populate `head` from buffered chunks before moving them to disk.
      for (const c of part.chunks) {
        if (part.headSize >= HEAD_BYTES) break;
        const take = c.subarray(0, HEAD_BYTES - part.headSize);
        part.head.push(Buffer.from(take));
        part.headSize += take.length;
      }
      await openDiskSink(part);
    }
    if (part.headSize < HEAD_BYTES) {
      const take = bytes.subarray(0, HEAD_BYTES - part.headSize);
      part.head.push(Buffer.from(take));
      part.headSize += take.length;
    }
    part.sink?.write(bytes);
    part.unflushed += bytes.length;
    // Lets the disk catch up without flushing every tiny chunk.
    if (part.unflushed >= DISK_FLUSH_BYTES) {
      await part.sink?.flush();
      part.unflushed = 0;
    }
  };

  const finishPart = async () => {
    if (!part) return;
    if (part.kind === "field") {
      fields[part.name] = Buffer.concat(part.chunks).toString("utf8");
    } else if (part.kind === "file") {
      if (part.sink && part.path) {
        await part.sink.end();
        file = {
          name: part.name,
          contentType: part.contentType,
          path: part.path,
          size: part.size,
          sha256: part.hash.digest("hex"),
          head: new Uint8Array(Buffer.concat(part.head)),
        };
      } else {
        const joined = part.chunks.length === 1 && part.chunks[0] ? part.chunks[0] : Buffer.concat(part.chunks);
        const bytes = new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
        file = {
          name: part.name,
          contentType: part.contentType,
          bytes,
          size: part.size,
          sha256: part.hash.digest("hex"),
          head: bytes.length <= HEAD_BYTES ? bytes : bytes.subarray(0, HEAD_BYTES),
        };
      }
    }
    part = null;
  };

  const startPart = async (rawHeaders: string) => {
    const h = partHeaders(rawHeaders);
    if (h.name === fileField && h.filename !== null && !file && !part) {
      const next: Extract<Part, { kind: "file" }> = {
        kind: "file",
        sink: null,
        chunks: [],
        unflushed: 0,
        hash: createHash("sha256"),
        size: 0,
        head: [],
        headSize: 0,
        name: h.filename,
        contentType: h.contentType,
        path: null,
      };
      if (inMemoryLimit <= 0) await openDiskSink(next);
      part = next;
    } else if (h.name && h.filename === null) {
      part = { kind: "field", name: h.name, chunks: [] };
    } else {
      part = { kind: "skip" };
    }
  };

  // One step over what is pending; false when it needs more bytes.
  const step = async (ended: boolean): Promise<boolean> => {
    switch (state) {
      case "preamble": {
        const at = pending.indexOf(opening);
        if (at < 0) {
          // Keeps what could still be the start of the boundary.
          pending = pending.subarray(Math.max(0, pending.length - opening.length));
          return false;
        }
        pending = pending.subarray(at + opening.length);
        state = "after";
        return true;
      }
      case "after": {
        if (pending.length < 2) return false;
        if (pending[0] === 0x2d && pending[1] === 0x2d) {
          state = "done";
          return false;
        }
        const crlf = pending.indexOf(CRLF);
        if (crlf < 0) {
          if (pending.length > 256) throw new BadUpload("the upload's parts are malformed");
          return false;
        }
        pending = pending.subarray(crlf + 2);
        state = "headers";
        return true;
      }
      case "headers": {
        const end = pending.indexOf(HEADERS_END);
        if (end < 0) {
          if (pending.length > HEADER_BYTES) throw new BadUpload("the upload's parts are malformed");
          return false;
        }
        await startPart(pending.subarray(0, end).toString("utf8"));
        pending = pending.subarray(end + HEADERS_END.length);
        state = "body";
        return true;
      }
      case "body": {
        const at = pending.indexOf(delimiter);
        if (at < 0) {
          // Everything but a tail that could be the start of the delimiter.
          const keep = ended ? 0 : delimiter.length - 1;
          const out = pending.length - keep;
          if (out > 0) {
            await write(Buffer.from(pending.subarray(0, out)));
            pending = pending.subarray(out);
          }
          return false;
        }
        await write(Buffer.from(pending.subarray(0, at)));
        await finishPart();
        pending = pending.subarray(at + delimiter.length);
        state = "after";
        return true;
      }
      case "done":
        return false;
    }
  };

  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) pending = pending.length ? Buffer.concat([pending, value]) : Buffer.from(value);
      while (await step(done)) {}
      if (done || state === "done") break;
    }
    if (state !== "done") throw new BadUpload("the upload ended before its last part");
  } catch (error) {
    reader.cancel().catch(() => {});
    const open = part as Part | null;
    if (open?.kind === "file" && open.sink) await Promise.resolve(open.sink.end()).catch(() => {});
    await discard();
    throw error;
  }
  return { fields, file, discard };
}

export interface StreamedUploadBatch {
  fields: Record<string, string>;
  files: (SpooledFile & { name: string; contentType: string | null })[];
  /** Removes any temp files spooled on disk: call once stored or refused. */
  discard(): Promise<void>;
}

/**
 * Reads a `multipart/form-data` upload carrying multiple `file` parts (e.g. attaching 4 files to a chat message in one
 * request). Files up to `inMemoryMaxBytes` stay in memory; larger ones spill to disk. Caps count at `maxFiles`, each
 * file at `maxFileBytes`, and total bytes at `maxTotalBytes`.
 */
export async function readStreamedUploadBatch(
  request: Request,
  options: {
    maxFiles: number;
    maxFileBytes: number;
    maxTotalBytes: number;
    fieldBytes: number;
    inMemoryMaxBytes?: number;
    fileField?: string;
  },
): Promise<StreamedUploadBatch> {
  const fileField = options.fileField ?? "file";
  const inMemoryLimit = options.inMemoryMaxBytes ?? IN_MEMORY_UPLOAD_BYTES;
  const boundary = boundaryOf(request.headers.get("content-type"));
  const rawLength = request.headers.get("content-length");
  const length = rawLength !== null && rawLength.trim() !== "" ? Number(rawLength) : Number.NaN;
  if (Number.isFinite(length) && length > options.maxTotalBytes + options.fieldBytes) throw new UploadTooLarge();
  if (!request.body) throw new BadUpload("send the files in the field file");
  const fastTotalLimit = Math.min(options.maxTotalBytes, inMemoryLimit * 4);
  if (inMemoryLimit > 0 && Number.isFinite(length) && length > 0 && length <= fastTotalLimit) {
    const raw = Buffer.from(await request.arrayBuffer());
    const parsed = parseMultipartBuffer(raw, boundary, {
      fileField,
      maxFiles: options.maxFiles,
      maxFileBytes: options.maxFileBytes,
      maxTotalBytes: options.maxTotalBytes,
      fieldBytes: options.fieldBytes,
    });
    return { fields: parsed.fields, files: parsed.files, discard: async () => {} };
  }

  const opening = Buffer.from(`--${boundary}`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const fields: Record<string, string> = {};
  const files: (SpooledFile & { name: string; contentType: string | null })[] = [];
  let fieldBytes = 0;
  let totalFileBytes = 0;
  let dir: string | null = null;
  let diskFileIndex = 0;
  const discard = async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  };

  type Part =
    | { kind: "field"; name: string; chunks: Buffer[] }
    | {
        kind: "file";
        sink: ReturnType<ReturnType<typeof Bun.file>["writer"]> | null;
        chunks: Buffer[];
        unflushed: number;
        hash: ReturnType<typeof createHash>;
        size: number;
        head: Buffer[];
        headSize: number;
        name: string;
        contentType: string | null;
        path: string | null;
      }
    | { kind: "skip" };
  let part: Part | null = null;
  type State = "preamble" | "headers" | "body" | "after" | "done";
  let state = "preamble" as State;
  let pending: Buffer = Buffer.alloc(0);

  const openDiskSink = async (p: Extract<Part, { kind: "file" }>) => {
    if (!dir) dir = await mkdtemp(join(tmpdir(), "dougbot-upload-batch-"));
    const path = join(dir, `file-${diskFileIndex++}`);
    const sink = Bun.file(path).writer({ highWaterMark: DISK_FLUSH_BYTES });
    p.path = path;
    p.sink = sink;
    if (p.chunks.length > 0) {
      for (const c of p.chunks) {
        sink.write(c);
        p.unflushed += c.length;
      }
      p.chunks.length = 0;
      if (p.unflushed >= DISK_FLUSH_BYTES) {
        await sink.flush();
        p.unflushed = 0;
      }
    }
  };

  const write = async (bytes: Buffer) => {
    if (bytes.length === 0 || !part || part.kind === "skip") return;
    if (part.kind === "field") {
      fieldBytes += bytes.length;
      if (fieldBytes > options.fieldBytes) throw new UploadTooLarge();
      part.chunks.push(bytes);
      return;
    }
    part.size += bytes.length;
    totalFileBytes += bytes.length;
    if (part.size > options.maxFileBytes || totalFileBytes > options.maxTotalBytes) throw new UploadTooLarge();
    part.hash.update(bytes);
    if (part.sink === null) {
      if (part.size <= inMemoryLimit) {
        part.chunks.push(bytes);
        return;
      }
      for (const c of part.chunks) {
        if (part.headSize >= HEAD_BYTES) break;
        const take = c.subarray(0, HEAD_BYTES - part.headSize);
        part.head.push(Buffer.from(take));
        part.headSize += take.length;
      }
      await openDiskSink(part);
    }
    if (part.headSize < HEAD_BYTES) {
      const take = bytes.subarray(0, HEAD_BYTES - part.headSize);
      part.head.push(Buffer.from(take));
      part.headSize += take.length;
    }
    part.sink?.write(bytes);
    part.unflushed += bytes.length;
    if (part.unflushed >= DISK_FLUSH_BYTES) {
      await part.sink?.flush();
      part.unflushed = 0;
    }
  };

  const finishPart = async () => {
    if (!part) return;
    if (part.kind === "field") {
      fields[part.name] = Buffer.concat(part.chunks).toString("utf8");
    } else if (part.kind === "file") {
      if (part.sink && part.path) {
        await part.sink.end();
        files.push({
          name: part.name,
          contentType: part.contentType,
          path: part.path,
          size: part.size,
          sha256: part.hash.digest("hex"),
          head: new Uint8Array(Buffer.concat(part.head)),
        });
      } else {
        const joined = part.chunks.length === 1 && part.chunks[0] ? part.chunks[0] : Buffer.concat(part.chunks);
        const bytes = new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
        files.push({
          name: part.name,
          contentType: part.contentType,
          bytes,
          size: part.size,
          sha256: part.hash.digest("hex"),
          head: bytes.length <= HEAD_BYTES ? bytes : bytes.subarray(0, HEAD_BYTES),
        });
      }
    }
    part = null;
  };

  const startPart = async (rawHeaders: string) => {
    const h = partHeaders(rawHeaders);
    if ((h.name === fileField || h.name === `${fileField}s`) && h.filename !== null) {
      if (files.length >= options.maxFiles) throw new BadUpload(`at most ${options.maxFiles} files per batch`);
      const next: Extract<Part, { kind: "file" }> = {
        kind: "file",
        sink: null,
        chunks: [],
        unflushed: 0,
        hash: createHash("sha256"),
        size: 0,
        head: [],
        headSize: 0,
        name: h.filename,
        contentType: h.contentType,
        path: null,
      };
      if (inMemoryLimit <= 0) await openDiskSink(next);
      part = next;
    } else if (h.name && h.filename === null) {
      part = { kind: "field", name: h.name, chunks: [] };
    } else {
      part = { kind: "skip" };
    }
  };

  const step = async (ended: boolean): Promise<boolean> => {
    switch (state) {
      case "preamble": {
        const at = pending.indexOf(opening);
        if (at < 0) {
          pending = pending.subarray(Math.max(0, pending.length - opening.length));
          return false;
        }
        pending = pending.subarray(at + opening.length);
        state = "after";
        return true;
      }
      case "after": {
        if (pending.length < 2) return false;
        if (pending[0] === 0x2d && pending[1] === 0x2d) {
          state = "done";
          return false;
        }
        const crlf = pending.indexOf(CRLF);
        if (crlf < 0) {
          if (pending.length > 256) throw new BadUpload("the upload's parts are malformed");
          return false;
        }
        pending = pending.subarray(crlf + 2);
        state = "headers";
        return true;
      }
      case "headers": {
        const end = pending.indexOf(HEADERS_END);
        if (end < 0) {
          if (pending.length > HEADER_BYTES) throw new BadUpload("the upload's parts are malformed");
          return false;
        }
        await startPart(pending.subarray(0, end).toString("utf8"));
        pending = pending.subarray(end + HEADERS_END.length);
        state = "body";
        return true;
      }
      case "body": {
        const at = pending.indexOf(delimiter);
        if (at < 0) {
          const keep = ended ? 0 : delimiter.length - 1;
          const out = pending.length - keep;
          if (out > 0) {
            await write(Buffer.from(pending.subarray(0, out)));
            pending = pending.subarray(out);
          }
          return false;
        }
        await write(Buffer.from(pending.subarray(0, at)));
        await finishPart();
        pending = pending.subarray(at + delimiter.length);
        state = "after";
        return true;
      }
      case "done":
        return false;
    }
  };

  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) pending = pending.length ? Buffer.concat([pending, value]) : Buffer.from(value);
      while (await step(done)) {}
      if (done || state === "done") break;
    }
    if (state !== "done") throw new BadUpload("the upload ended before its last part");
  } catch (error) {
    reader.cancel().catch(() => {});
    const open = part as Part | null;
    if (open?.kind === "file" && open.sink) await Promise.resolve(open.sink.end()).catch(() => {});
    await discard();
    throw error;
  }
  return { fields, files, discard };
}
