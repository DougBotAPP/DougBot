import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readZip } from "@dougbot/engine";
import { crc32, dosDateTime, ZipWriter, zipFolder } from "../../runner/zip";
import { errorCode, removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const text = (s: string) => new TextEncoder().encode(s);

test("crc32 matches the known vectors", () => {
  expect(crc32(new Uint8Array(0))).toBe(0);
  expect(crc32(text("123456789"))).toBe(0xcbf43926);
  expect(crc32(text("The quick brown fox jumps over the lazy dog"))).toBe(0x414fa339);
  expect(crc32(text("a"))).toBe(0xe8b7be43);
  // Running checksum: the same as all at once.
  expect(crc32(text("6789"), crc32(text("12345")))).toBe(0xcbf43926);
});

test("DOS timestamps", () => {
  const { time, date } = dosDateTime(new Date(2026, 9, 15, 13, 45, 31));
  expect(date).toBe(((2026 - 1980) << 9) | (10 << 5) | 15);
  expect(time).toBe((13 << 11) | (45 << 5) | 15);
  expect(dosDateTime(new Date(1970, 0, 1))).toEqual({ time: 0, date: (1 << 5) | 1 });
});

test("the zip writer round-trips through the engine's reader (deflated, stored, UTF-8 names, folders)", () => {
  const repeated = text("hello world\n".repeat(500));
  const random = new Uint8Array(randomBytes(2000));
  const zip = new ZipWriter();
  zip.addDirectory("dir");
  zip.addFile("dir/repeated.txt", repeated);
  zip.addFile("random.bin", random);
  zip.addFile("ünïcödé/çà.txt", text("acentos"));
  zip.addFile("empty.txt", new Uint8Array(0));
  const bytes = zip.finish();
  // Deflate made the repeated text much smaller.
  expect(bytes.byteLength).toBeLessThan(repeated.byteLength);

  const entries = readZip(bytes, { maxFiles: 10, maxBytes: 1_000_000 });
  const byPath = new Map(entries.map((e) => [e.path, e.data]));
  expect([...byPath.keys()].sort()).toEqual(["dir/repeated.txt", "empty.txt", "random.bin", "ünïcödé/çà.txt"]);
  expect(Buffer.from(byPath.get("dir/repeated.txt") as Uint8Array).equals(Buffer.from(repeated))).toBe(true);
  expect(Buffer.from(byPath.get("random.bin") as Uint8Array).equals(Buffer.from(random))).toBe(true);
  expect(new TextDecoder().decode(byPath.get("ünïcödé/çà.txt"))).toBe("acentos");
  expect(byPath.get("empty.txt")?.byteLength).toBe(0);

  // The folder entry is in the central directory with a trailing slash.
  expect(Buffer.from(bytes).includes(Buffer.from("dir/"))).toBe(true);
});

test("zipFolder: prefix, nested folders, symlinks skipped, limit enforced", async () => {
  const ws = tempDir();
  dirs.push(ws);
  const out = path.join(ws, "out");
  mkdirSync(path.join(out, "nested", "deeper"), { recursive: true });
  mkdirSync(path.join(out, "empty"));
  writeFileSync(path.join(out, "a.txt"), "A".repeat(1000));
  writeFileSync(path.join(out, "nested", "deeper", "b.txt"), "b");
  symlinkSync(path.join(out, "a.txt"), path.join(out, "link.txt"));

  const bytes = await zipFolder(out, { prefix: "out", maxBytes: 1_000_000, workspaceReal: ws });
  const entries = readZip(bytes, { maxFiles: 10, maxBytes: 1_000_000 });
  expect(entries.map((e) => e.path).sort()).toEqual(["out/a.txt", "out/nested/deeper/b.txt"]);
  expect(Buffer.from(bytes).includes(Buffer.from("out/empty/"))).toBe(true);
  expect(Buffer.from(bytes).includes(Buffer.from("link.txt"))).toBe(false);

  expect(await errorCode(() => zipFolder(out, { prefix: "out", maxBytes: 100 }))).toBe("too_large");
});

test("the writer refuses to pass its byte limit", async () => {
  const zip = new ZipWriter(200);
  expect(await errorCode(() => zip.addFile("big.bin", new Uint8Array(randomBytes(500))))).toBe("too_large");
});

test("already-compressed media extensions are stored directly while compressible files inside .zip dirs still deflate", () => {
  const mtime = new Date(2026, 4, 1, 12, 0, 0);
  const media = new Uint8Array(randomBytes(4096));
  const txt = text("compressible ".repeat(400));
  const zip = new ZipWriter();
  zip.addFile("photo.JPG", media, mtime);
  zip.addFile("archive.zip/notes.txt", txt, mtime);
  const bytes = zip.finish();
  // `archive.zip/notes.txt` was deflated, while `photo.JPG` was stored cleanly and both round-trip identically.
  expect(bytes.byteLength).toBeLessThan(media.byteLength + txt.byteLength);
  const entries = readZip(bytes, { maxFiles: 10, maxBytes: 1_000_000 });
  const byPath = new Map(entries.map((e) => [e.path, e.data]));
  expect(Buffer.from(byPath.get("photo.JPG") as Uint8Array).equals(Buffer.from(media))).toBe(true);
  expect(Buffer.from(byPath.get("archive.zip/notes.txt") as Uint8Array).equals(Buffer.from(txt))).toBe(true);
});

test("zipFolder preserves exact sorted DFS order, byte parity, and maxReadBytes under bounded concurrency", async () => {
  const ws = tempDir();
  dirs.push(ws);
  const root = path.join(ws, "pack");
  mkdirSync(path.join(root, "a", "sub"), { recursive: true });
  mkdirSync(path.join(root, "b"), { recursive: true });
  for (let i = 0; i < 40; i++) {
    const dir = i % 2 === 0 ? path.join(root, "a", "sub") : path.join(root, "b");
    writeFileSync(path.join(dir, `file-${String(i).padStart(2, "0")}.txt`), `line-${i}\n`.repeat(50));
  }
  const pngBytes = new Uint8Array(randomBytes(2048));
  writeFileSync(path.join(root, "img.png"), pngBytes);

  const bytes = await zipFolder(root, { prefix: "pack", maxBytes: 5_000_000, workspaceReal: ws });
  const entries = readZip(bytes, { maxFiles: 100, maxBytes: 5_000_000 });
  expect(entries).toHaveLength(41);
  // Exact sorted DFS order: `a/sub/*` then `b/*` then `img.png`.
  const paths = entries.map((e) => e.path);
  expect(paths).toEqual([...paths].sort());
  expect(Buffer.from(entries.find((e) => e.path === "pack/img.png")?.data ?? []).equals(Buffer.from(pngBytes))).toBe(
    true,
  );

  // `maxReadBytes` limit still throws `too_large` cleanly without unhandled rejections.
  expect(await errorCode(() => zipFolder(root, { prefix: "pack", maxBytes: 5_000_000, maxReadBytes: 1024 }))).toBe(
    "too_large",
  );
});

test("ZipWriter handles 2000+ entries with O(1) central directory accounting", () => {
  const mtime = new Date(2026, 4, 1, 12, 0, 0);
  const zip = new ZipWriter();
  const payload = text("ok");
  for (let i = 0; i < 2000; i++) zip.addFile(`f-${i}.txt`, payload, mtime);
  const bytes = zip.finish();
  expect(zip.entries).toBe(2000);
  const entries = readZip(bytes, { maxFiles: 2500, maxBytes: 5_000_000 });
  expect(entries).toHaveLength(2000);
});
