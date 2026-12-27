import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { Plugin } from "vite";

const CACHE_VERSION = "v1";
const NOOP_SENTINEL = "\0DOUGBOT_RC_NOOP";

/** Exact file/code filter matching `@rolldown/plugin-babel` + `@vitejs/plugin-react` `reactCompilerPreset()`. */
const INCLUDE_RE = /\.(?:[jt]sx?|[cm][jt]s)(?:$|\?)/;
const EXCLUDE_RE = /[/\\]node_modules[/\\]|^\0rolldown\/runtime\.js$/;
const CODE_FILTER_RE = /forwardRef|memo|\b(?:[A-Z]|use[A-Z0-9])/;

interface TransformOutcome {
  code: string | null;
  map: unknown;
}

interface WorkerErrorPayload {
  message: string;
  loc?: { line: number; column: number };
  pos?: number;
  code?: string;
  reasonCode?: string;
}

type WorkerReply =
  | { id: number; ok: true; code: string | null; map: unknown }
  | { id: number; ok: false; error: WorkerErrorPayload };

interface PendingTask {
  id: number;
  code: string;
  filename: string;
  sourceMap: boolean;
  resolve: (out: TransformOutcome) => void;
  reject: (err: WorkerErrorPayload) => void;
}

let cachedVersionsKey: string | undefined;
let tempCounter = 0;

function versionsKey(): string {
  if (cachedVersionsKey) return cachedVersionsKey;
  const req = createRequire(import.meta.url);
  const readVersion = (pkgName: string) => {
    try {
      const pkgPath = req.resolve(`${pkgName}/package.json`);
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
      return parsed.version ?? "unknown";
    } catch {
      return "unknown";
    }
  };
  cachedVersionsKey = `${CACHE_VERSION}\0${readVersion("babel-plugin-react-compiler")}\0${readVersion("@babel/core")}`;
  return cachedVersionsKey;
}

function maxWorkers(): number {
  const raw = process.env.VITE_RC_WORKERS;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return Math.max(1, Math.min(availableParallelism() - 1, 16));
}

function cachePathFor(cacheDir: string, filename: string, sourceMap: boolean, code: string): string {
  const hash = createHash("sha256")
    .update(versionsKey())
    .update("\0")
    .update(sourceMap ? "1" : "0")
    .update("\0")
    .update(filename)
    .update("\0")
    .update(code)
    .digest("hex");
  return join(cacheDir, hash.slice(0, 2), `${hash}.${sourceMap ? "json" : "js"}`);
}

async function readDiskCache(path: string, sourceMap: boolean): Promise<TransformOutcome | null> {
  try {
    const raw = await readFile(path, "utf8");
    if (!sourceMap) {
      return raw === NOOP_SENTINEL ? { code: null, map: null } : { code: raw, map: null };
    }
    const parsed = JSON.parse(raw) as { code: string | null; map: unknown };
    return { code: parsed.code, map: parsed.map };
  } catch {
    return null;
  }
}

async function writeDiskCache(path: string, sourceMap: boolean, outcome: TransformOutcome): Promise<void> {
  const tmp = `${path}.${process.pid}.${++tempCounter}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    const payload = sourceMap ? JSON.stringify(outcome) : (outcome.code ?? NOOP_SENTINEL);
    await writeFile(tmp, payload, "utf8");
    await rename(tmp, path);
  } catch {
    await unlink(tmp).catch(() => {});
  }
}

class CompilerWorkerPool {
  readonly #script: string;
  readonly #limit: number;
  readonly #unrefIdle: boolean;
  readonly #workers = new Set<Worker>();
  readonly #idle: Worker[] = [];
  readonly #queue: PendingTask[] = [];
  readonly #inFlight = new Map<number, { worker: Worker; task: PendingTask }>();
  #nextId = 0;
  #closed = false;

  constructor(script: string, limit: number, unrefIdle: boolean) {
    this.#script = script;
    this.#limit = limit;
    this.#unrefIdle = unrefIdle;
  }

  run(filename: string, code: string, sourceMap: boolean): Promise<TransformOutcome> {
    if (this.#closed) return Promise.reject({ message: "React Compiler worker pool is closed" });
    return new Promise<TransformOutcome>((resolve, reject) => {
      const task: PendingTask = { id: ++this.#nextId, code, filename, sourceMap, resolve, reject };
      const worker = this.#acquireWorker();
      if (worker) {
        this.#dispatch(worker, task);
      } else {
        this.#queue.push(task);
      }
    });
  }

  #acquireWorker(): Worker | null {
    const reused = this.#idle.pop();
    if (reused) {
      if (this.#unrefIdle) reused.ref();
      return reused;
    }
    if (this.#workers.size >= this.#limit) return null;
    const worker = new Worker(this.#script);
    this.#workers.add(worker);
    worker.on("message", (reply: WorkerReply) => {
      const entry = this.#inFlight.get(reply.id);
      if (!entry) return;
      this.#inFlight.delete(reply.id);
      if (reply.ok) entry.task.resolve({ code: reply.code, map: reply.map });
      else entry.task.reject(reply.error);
      this.#releaseWorker(worker);
    });
    worker.on("error", (err) => {
      this.#dropWorker(worker, { message: err instanceof Error ? err.message : String(err) });
    });
    worker.on("exit", (code) => {
      if (!this.#closed && code !== 0) {
        this.#dropWorker(worker, { message: `React Compiler worker exited with code ${code}` });
      } else {
        this.#workers.delete(worker);
      }
    });
    return worker;
  }

  #dispatch(worker: Worker, task: PendingTask) {
    this.#inFlight.set(task.id, { worker, task });
    worker.postMessage({
      id: task.id,
      code: task.code,
      filename: task.filename,
      sourceMap: task.sourceMap,
    });
  }

  #releaseWorker(worker: Worker) {
    if (this.#closed || !this.#workers.has(worker)) return;
    const next = this.#queue.shift();
    if (next) {
      this.#dispatch(worker, next);
    } else {
      if (this.#unrefIdle) worker.unref();
      this.#idle.push(worker);
    }
  }

  #dropWorker(worker: Worker, error: WorkerErrorPayload) {
    this.#workers.delete(worker);
    const idx = this.#idle.indexOf(worker);
    if (idx !== -1) this.#idle.splice(idx, 1);
    for (const [id, entry] of this.#inFlight) {
      if (entry.worker === worker) {
        this.#inFlight.delete(id);
        entry.task.reject(error);
      }
    }
    if (this.#workers.size === 0 && this.#queue.length > 0 && !this.#closed) {
      const next = this.#queue.shift();
      const fresh = this.#acquireWorker();
      if (next && fresh) this.#dispatch(fresh, next);
    }
  }

  async shutdown(): Promise<void> {
    this.#closed = true;
    const workers = [...this.#workers];
    this.#workers.clear();
    this.#idle.length = 0;
    for (const task of this.#queue.splice(0)) {
      task.reject({ message: "React Compiler worker pool terminated" });
    }
    for (const { task } of this.#inFlight.values()) {
      task.reject({ message: "React Compiler worker pool terminated" });
    }
    this.#inFlight.clear();
    await Promise.allSettled(workers.map((w) => w.terminate()));
  }
}

/**
 * Parallel worker-thread React Compiler transform with content-hash disk cache.
 * Preserves `@rolldown/plugin-babel` + `reactCompilerPreset()` filtering and Babel options so compiled output
 * is byte-identical while distributing Babel work across CPU cores and omitting unused prod source maps.
 */
export function reactCompiler(): Plugin {
  let rootDir = dirname(fileURLToPath(import.meta.url));
  let isBuild = true;
  let wantSourceMap = false;
  let cacheDir = join(rootDir, "node_modules/.cache/dougbot-rc");
  let pool: CompilerWorkerPool | null = null;
  const pendingWrites = new Set<Promise<void>>();

  const getPool = () => {
    if (!pool) {
      const script = join(rootDir, "vite-react-compiler-worker.mjs");
      pool = new CompilerWorkerPool(script, maxWorkers(), !isBuild);
    }
    return pool;
  };

  const shutdown = async () => {
    const activePool = pool;
    pool = null;
    await Promise.all([
      activePool ? activePool.shutdown() : Promise.resolve(),
      pendingWrites.size > 0 ? Promise.allSettled(pendingWrites) : Promise.resolve(),
    ]);
  };

  return {
    name: "dougbot:react-compiler",
    enforce: "pre",
    config() {
      return { optimizeDeps: { include: ["react/compiler-runtime"] } };
    },
    configResolved(config) {
      rootDir = config.root;
      isBuild = config.command === "build";
      wantSourceMap = !isBuild || Boolean(config.build.sourcemap);
      cacheDir = join(config.root, "node_modules/.cache/dougbot-rc");
    },
    applyToEnvironment(environment) {
      return environment.config.consumer === "client";
    },
    configureServer(server) {
      server.httpServer?.once("close", () => {
        void shutdown();
      });
    },
    async buildEnd() {
      if (isBuild) await shutdown();
    },
    async closeBundle() {
      await shutdown();
    },
    transform: {
      filter: {
        id: {
          include: [INCLUDE_RE],
          exclude: [EXCLUDE_RE],
        },
        code: CODE_FILTER_RE,
      },
      async handler(code, id) {
        const cachePath = cachePathFor(cacheDir, id, wantSourceMap, code);
        const cached = await readDiskCache(cachePath, wantSourceMap);
        if (cached) {
          if (cached.code === null) return;
          return { code: cached.code, map: cached.map as null };
        }

        let outcome: TransformOutcome;
        try {
          outcome = await getPool().run(id, code, wantSourceMap);
        } catch (err) {
          const e = err as WorkerErrorPayload;
          this.error({
            message: `[BabelError] ${e.message ?? String(err)}`,
            loc: e.loc,
            pos: e.pos,
            pluginCode: e.code || e.reasonCode ? `${e.code}:${e.reasonCode}` : undefined,
          });
        }

        const write = writeDiskCache(cachePath, wantSourceMap, outcome).finally(() => {
          pendingWrites.delete(write);
        });
        pendingWrites.add(write);

        if (outcome.code === null) return;
        return { code: outcome.code, map: outcome.map as null };
      },
    },
  };
}
