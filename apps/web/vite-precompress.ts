import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { brotliCompress, constants, gzip, zstdCompress } from "node:zlib";
import type { Plugin } from "vite";

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);
const zstd = promisify(zstdCompress);
const ZSTD_BUILD_LEVEL = 17;
/** Cache envelope magic ("DPC1") + three big-endian uint32 byte lengths (zst, br, gz). */
const CACHE_MAGIC = Buffer.from("DPC1", "ascii");
const CACHE_HEADER_BYTES = 16;
const CACHE_SUBDIR = "v1-z17-b11-g9";
const CACHE_IO_CONCURRENCY = 32;
const DEFAULT_CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), "node_modules/.cache/dougbot-precompress");

/** Text the server may send compressed. Source maps stay as they are: only developer tools ask for them. */
export const COMPRESSED = /\.(?:js|mjs|css|html|svg|json|txt|xml|webmanifest)$/;
/** Under this a compressed copy saves less than its headers cost. */
export const MIN_BYTES = 1024;

type Algo = "zst" | "br" | "gz";
const ALGO_WEIGHT: Record<Algo, number> = { br: 3, zst: 2, gz: 1 };

interface CachedVariants {
  zst: Uint8Array | null;
  br: Uint8Array | null;
  gz: Uint8Array | null;
}

let tempCounter = 0;

function workerCount(taskCount: number): number {
  const raw = process.env.VITE_PRECOMPRESS_WORKERS;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  const max = Number.isFinite(parsed) && parsed > 0 ? parsed : Math.max(1, Math.min(availableParallelism() - 1, 16));
  return Math.max(1, Math.min(max, taskCount));
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function cachePathFor(cacheDir: string, hash: string): string {
  return join(cacheDir, CACHE_SUBDIR, hash.slice(0, 2), `${hash}.bin`);
}

function encodeCacheEntry(variants: CachedVariants): Buffer {
  const zstLen = variants.zst?.byteLength ?? 0;
  const brLen = variants.br?.byteLength ?? 0;
  const gzLen = variants.gz?.byteLength ?? 0;
  const out = Buffer.allocUnsafe(CACHE_HEADER_BYTES + zstLen + brLen + gzLen);
  CACHE_MAGIC.copy(out, 0);
  out.writeUInt32BE(zstLen, 4);
  out.writeUInt32BE(brLen, 8);
  out.writeUInt32BE(gzLen, 12);
  let offset = CACHE_HEADER_BYTES;
  if (variants.zst && zstLen > 0) {
    out.set(variants.zst, offset);
    offset += zstLen;
  }
  if (variants.br && brLen > 0) {
    out.set(variants.br, offset);
    offset += brLen;
  }
  if (variants.gz && gzLen > 0) {
    out.set(variants.gz, offset);
  }
  return out;
}

function decodeCacheEntry(buf: Buffer): CachedVariants | null {
  if (buf.length < CACHE_HEADER_BYTES) return null;
  if (buf.subarray(0, 4).compare(CACHE_MAGIC) !== 0) return null;
  const zstLen = buf.readUInt32BE(4);
  const brLen = buf.readUInt32BE(8);
  const gzLen = buf.readUInt32BE(12);
  if (CACHE_HEADER_BYTES + zstLen + brLen + gzLen !== buf.length) return null;
  let offset = CACHE_HEADER_BYTES;
  const zst = zstLen > 0 ? buf.subarray(offset, offset + zstLen) : null;
  offset += zstLen;
  const br = brLen > 0 ? buf.subarray(offset, offset + brLen) : null;
  offset += brLen;
  const gzBuf = gzLen > 0 ? buf.subarray(offset, offset + gzLen) : null;
  return { zst, br, gz: gzBuf };
}

async function readCache(cacheDir: string, hash: string): Promise<CachedVariants | null> {
  try {
    const raw = await readFile(cachePathFor(cacheDir, hash));
    return decodeCacheEntry(raw);
  } catch {
    return null;
  }
}

async function writeCache(cacheDir: string, hash: string, variants: CachedVariants): Promise<void> {
  const target = cachePathFor(cacheDir, hash);
  const tmp = `${target}.${process.pid}.${++tempCounter}.tmp`;
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(tmp, encodeCacheEntry(variants));
    await rename(tmp, target);
  } catch {
    await unlink(tmp).catch(() => {});
  }
}

async function writeVariants(file: string, variants: CachedVariants): Promise<void> {
  const ops: Promise<void>[] = [];
  if (variants.zst) ops.push(writeFile(`${file}.zst`, variants.zst));
  if (variants.br) ops.push(writeFile(`${file}.br`, variants.br));
  if (variants.gz) ops.push(writeFile(`${file}.gz`, variants.gz));
  if (ops.length > 0) await Promise.all(ops);
}

export async function compressFile(file: string, cacheDir = DEFAULT_CACHE_DIR) {
  const bytes = await readFile(file);
  if (bytes.length < MIN_BYTES) return;
  const hash = sha256Hex(bytes);
  const cached = await readCache(cacheDir, hash);
  if (cached) {
    await writeVariants(file, cached);
    return;
  }
  const [zst, br, gzipped] = await Promise.all([
    zstd(bytes, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_BUILD_LEVEL } }),
    brotli(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    }),
    gz(bytes, { level: constants.Z_BEST_COMPRESSION }),
  ]);
  const variants: CachedVariants = {
    zst: zst.length < bytes.length ? zst : null,
    br: br.length < bytes.length ? br : null,
    gz: gzipped.length < bytes.length ? gzipped : null,
  };
  await writeVariants(file, variants);
  await writeCache(cacheDir, hash, variants);
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)])),
  );
  return nested.flat();
}

interface MissEntry {
  file: string;
  size: number;
  hash: string;
  remaining: number;
  variants: CachedVariants;
}

interface WorkerJob {
  id: number;
  entry: MissEntry;
  algo: Algo;
  weight: number;
}

type WorkerResponse = { id: number; ok: true; data: Uint8Array | null } | { id: number; ok: false; error: string };

async function compressMissesInPool(misses: MissEntry[], cacheDir: string, workerScript: string): Promise<void> {
  // Schedule individual (file, algo) jobs in LPT order (largest work first) so the heaviest
  // assets (e.g. mermaid.min.js) compress br/zst/gz concurrently across cores with no long tail.
  const jobs: WorkerJob[] = [];
  let nextId = 0;
  for (const entry of misses) {
    for (const algo of ["br", "zst", "gz"] as const) {
      jobs.push({ id: ++nextId, entry, algo, weight: entry.size * ALGO_WEIGHT[algo] });
    }
  }
  jobs.sort((a, b) => b.weight - a.weight);

  const count = workerCount(jobs.length);
  const workers: Worker[] = [];
  const pendingWrites = new Set<Promise<void>>();
  let cursor = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      let active = 0;
      let settled = false;
      const inFlight = new Map<number, WorkerJob>();

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const dispatch = (worker: Worker) => {
        if (settled) return;
        const job = jobs[cursor++];
        if (!job) {
          if (active === 0) {
            settled = true;
            resolve();
          }
          return;
        }
        active++;
        inFlight.set(job.id, job);
        worker.postMessage({ id: job.id, file: job.entry.file, algo: job.algo });
      };

      for (let i = 0; i < count; i++) {
        const worker = new Worker(workerScript);
        workers.push(worker);
        worker.on("message", (msg: WorkerResponse) => {
          const job = inFlight.get(msg.id);
          if (!job) return;
          inFlight.delete(msg.id);
          active--;
          if (!msg.ok) {
            fail(new Error(`precompress (${job.algo}) failed for ${job.entry.file}: ${msg.error}`));
            return;
          }
          job.entry.variants[job.algo] = msg.data;
          job.entry.remaining--;
          if (job.entry.remaining === 0) {
            const write = writeCache(cacheDir, job.entry.hash, job.entry.variants).finally(() => {
              pendingWrites.delete(write);
            });
            pendingWrites.add(write);
          }
          dispatch(worker);
        });
        worker.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
        worker.on("exit", (code) => {
          if (!settled && code !== 0) fail(new Error(`precompress worker exited with code ${code}`));
        });
        dispatch(worker);
      }
    });
    if (pendingWrites.size > 0) await Promise.allSettled(pendingWrites);
  } finally {
    await Promise.allSettled(workers.map((w) => w.terminate()));
  }
}

/**
 * A `.zst`, `.br` and `.gz` copy beside every text file of the build, made once here at the highest level, so the
 * server sends them as they are and spends no time compressing per request.
 * A copy that isn't smaller is not written, and the server then sends the file itself.
 */
export function precompress(): Plugin {
  let rootDir = dirname(fileURLToPath(import.meta.url));
  let outDir = "dist";
  return {
    name: "dougbot:precompress",
    apply: "build",
    configResolved(config) {
      rootDir = config.root;
      outDir = join(config.root, config.build.outDir);
    },
    async closeBundle() {
      const candidates = (await filesUnder(outDir)).filter((file) => COMPRESSED.test(file));
      const sized = (
        await Promise.all(
          candidates.map(async (file) => ({
            file,
            size: (await stat(file)).size,
          })),
        )
      )
        .filter((entry) => entry.size >= MIN_BYTES)
        .sort((a, b) => b.size - a.size);

      if (sized.length === 0) return;

      const cacheDir = join(rootDir, "node_modules/.cache/dougbot-precompress");
      const workerScript = join(rootDir, "vite-precompress-worker.mjs");
      const misses: MissEntry[] = [];

      // Check content-hash cache first so warm builds avoid spawning worker threads completely.
      let index = 0;
      const checkWorker = async () => {
        while (index < sized.length) {
          const item = sized[index++];
          if (!item) break;
          const bytes = await readFile(item.file);
          const hash = sha256Hex(bytes);
          const cached = await readCache(cacheDir, hash);
          if (cached) {
            await writeVariants(item.file, cached);
          } else {
            misses.push({
              file: item.file,
              size: item.size,
              hash,
              remaining: 3,
              variants: { zst: null, br: null, gz: null },
            });
          }
        }
      };
      const readers = Math.min(CACHE_IO_CONCURRENCY, sized.length);
      await Promise.all(Array.from({ length: readers }, () => checkWorker()));

      if (misses.length > 0) {
        await compressMissesInPool(misses, cacheDir, workerScript);
      }
    },
  };
}
