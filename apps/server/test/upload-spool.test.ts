import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { readStreamedUpload, readStreamedUploadBatch, UploadTooLarge } from "../src/http/multipart-stream";
import { prepareTempDir, STALE_TEMP_MS } from "../src/temp-dir";

// a tmpfs is memory, and Docker counts what it holds against the container's limit. The app's /tmp was one
// with no size, and every upload of up to 2 GB, video cut or WhatsApp copy of a file went there (`tmpdir()`), so a few
// large files could take the app's whole memory and get it killed. The compose file now points TMPDIR at the files'
// disk, and the server makes that folder and clears what a stopped process left there.

type Service = { environment?: Record<string, string>; volumes?: string[]; tmpfs?: string[] };
const compose = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, "../../../docker-compose.yml"), "utf8")) as {
  services: Record<string, Service>;
};
const app = compose.services.dougbot as Service;
/** The image's own temp folder when TMPDIR is unset. */
const IMAGE_TMP = "/tmp";

let root = "";
let savedTmp: string | undefined;
beforeEach(() => {
  // The container's file system, under a folder of this test: `/data/files` is the volume, `/tmp` the tmpfs.
  root = mkdtempSync(join(tmpdir(), "spool-test-"));
  mkdirSync(join(root, "data/files"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  savedTmp = process.env.TMPDIR;
});
afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(root, { recursive: true, force: true });
});

/** Boots as the app's service does: its TMPDIR from the compose file, then the server's own step. */
async function bootLikeTheContainer() {
  process.env.TMPDIR = join(root, app.environment?.TMPDIR ?? IMAGE_TMP);
  await prepareTempDir(join(root, app.environment?.FILES_DIR ?? "/data/files"));
}
const inContainer = (path: string) => `/${relative(root, path)}`;

/** A multipart request streamed in 64 KiB chunks with no stated length, as a browser's large upload arrives. */
async function request(files: File[]) {
  const form = new FormData();
  for (const file of files) form.append("file", file);
  const res = new Response(form);
  const type = res.headers.get("content-type") ?? "";
  const bytes = new Uint8Array(await res.arrayBuffer());
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + 65536));
      at += 65536;
    },
  });
  return new Request("http://local/upload", {
    method: "POST",
    headers: { "content-type": type },
    body,
  });
}

const big = (mib: number, name = "video.mp4") => new File([new Uint8Array(mib * 1024 * 1024).fill(7)], name);

describe("uploads go to the files' disk, never the tmpfs", () => {
  test("the compose file gives the app's /tmp a size and points TMPDIR inside the files' volume", () => {
    expect(app.tmpfs?.some((m) => /^\/tmp:.*size=/.test(m))).toBe(true);
    const volume = (app.volumes ?? []).find((v) => v.startsWith("files:"))?.split(":")[1];
    expect(volume).toBe(app.environment?.FILES_DIR);
    expect(app.environment?.TMPDIR?.startsWith(`${volume}/`)).toBe(true);
  });

  test("a large upload is spooled on the files' disk, not in a tmpfs, and removed once stored", async () => {
    await bootLikeTheContainer();
    const upload = await readStreamedUpload(await request([big(8)]), {
      maxFileBytes: 64 * 1024 * 1024,
      fieldBytes: 1024,
    });
    const path = upload.file?.path ?? "";
    expect(upload.file?.size).toBe(8 * 1024 * 1024);
    const where = inContainer(path);
    const tmpfs = (app.tmpfs ?? []).map((m) => m.split(":")[0] as string);
    expect({ where, onTmpfs: tmpfs.some((m) => where.startsWith(`${m}/`)) }).toMatchObject({ onTmpfs: false });
    expect(where.startsWith("/data/files/")).toBe(true);
    await upload.discard();
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(process.env.TMPDIR as string)).toEqual([]);
  });

  test("an upload refused mid-way leaves nothing behind, one file or several", async () => {
    await bootLikeTheContainer();
    const one = await readStreamedUpload(await request([big(3)]), {
      maxFileBytes: 2 * 1024 * 1024,
      fieldBytes: 1024,
    }).catch((e) => e);
    expect(one).toBeInstanceOf(UploadTooLarge);
    const batch = await readStreamedUploadBatch(await request([big(6, "a.bin"), big(6, "b.bin")]), {
      maxFiles: 4,
      maxFileBytes: 16 * 1024 * 1024,
      maxTotalBytes: 8 * 1024 * 1024,
      fieldBytes: 1024,
    }).catch((e) => e);
    expect(batch).toBeInstanceOf(UploadTooLarge);
    expect(readdirSync(process.env.TMPDIR as string)).toEqual([]);
  });

  // 95bfd22392, 2a593f47a7. Exercise directories the readers actually create, including after a rename.
  test("boot reclaims abandoned upload folders but leaves recent files and managed caches in place", async () => {
    await bootLikeTheContainer();
    const filesDir = join(root, app.environment?.FILES_DIR ?? "/data/files");
    const dir = process.env.TMPDIR as string;
    const source = new File([await Bun.file(import.meta.path).arrayBuffer()], "test.ts");
    const options = { maxFileBytes: source.size, fieldBytes: 1024, inMemoryMaxBytes: 0 };
    const one = await readStreamedUpload(await request([source]), options);
    const batch = await readStreamedUploadBatch(await request([source]), {
      ...options,
      maxFiles: 2,
      maxTotalBytes: source.size,
    });
    const paths = [one.file?.path, batch.files[0]?.path];
    const cache = join(dir, "dougbot-upload-images");
    mkdirSync(cache);
    writeFileSync(join(cache, "metadata"), "images");
    const now = Date.now();
    const old = new Date(now - STALE_TEMP_MS - 1000);
    utimesSync(cache, old, old);
    for (const path of paths) {
      if (!path) throw Error("expected a file on disk");
      expect(existsSync(path)).toBe(true);
      await prepareTempDir(filesDir, { dir, now });
      expect(existsSync(path)).toBe(true);
      utimesSync(dirname(path), old, old);
      await prepareTempDir(filesDir, { dir, now });
      expect(existsSync(path)).toBe(false);
      expect(existsSync(cache)).toBe(true);
    }
  });

  test("the boot makes the folder on a new volume and clears what a stopped process left, a day on", async () => {
    const files = join(root, "data/files");
    const dir = join(files, ".tmp");
    mkdirSync(join(dir, "agentes-upload-old"), { recursive: true });
    writeFileSync(join(dir, "agentes-upload-old", "file"), "x");
    mkdirSync(join(dir, "agentes-upload-new"));
    mkdirSync(join(dir, "dougbot-whatsapp-files"));
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, "agentes-upload-old"), old, old);
    utimesSync(join(dir, "dougbot-whatsapp-files"), old, old);
    const result = await prepareTempDir(files, { dir });
    expect(result?.removed).toEqual(["agentes-upload-old"]);
    expect(readdirSync(dir).sort()).toEqual(["agentes-upload-new", "dougbot-whatsapp-files"]);

    rmSync(dir, { recursive: true });
    expect(await prepareTempDir(files, { dir })).toEqual({ dir, removed: [] });
    expect(existsSync(dir)).toBe(true);
  });

  test("a temp folder outside FILES_DIR (the system's own) is never swept", async () => {
    const outside = join(root, "tmp");
    writeFileSync(join(outside, "someone-elses"), "x");
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(join(outside, "someone-elses"), old, old);
    expect(await prepareTempDir(join(root, "data/files"), { dir: outside })).toBeNull();
    expect(await prepareTempDir(undefined, { dir: outside })).toBeNull();
    expect(await prepareTempDir(join(root, "data/files"), { dir: join(root, "data/files") })).toBeNull();
    expect(existsSync(join(outside, "someone-elses"))).toBe(true);
  });
});
