import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { exeName, findSidecar } from "../../../packages/adapters/src/ffmpeg";
import { readCapped } from "../../../packages/adapters/src/read-capped";
import { killTree } from "./firecrawl-local/driver";

const RELEASE = "https://github.com/cloudflare/cloudflared/releases/download/2026.12.0";
const MAX_BYTES = 64 * 1024 * 1024;
const FIRST_RESTART_MS = 500;
const windows = process.platform === "win32";

type Release = { url: string; sha256: string; archiveSha256?: string };
const releases: Record<string, Release> = {
  "linux-x64": {
    url: `${RELEASE}/cloudflared-linux-amd64`,
    sha256: "55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef",
  },
  "linux-arm64": {
    url: `${RELEASE}/cloudflared-linux-arm64`,
    sha256: "113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373",
  },
  "win32-x64": {
    url: `${RELEASE}/cloudflared-windows-amd64.exe`,
    sha256: "d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba",
  },
  "darwin-x64": {
    url: `${RELEASE}/cloudflared-darwin-amd64.tgz`,
    archiveSha256: "09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7",
    sha256: "0a36e20797f48bf8db09baa95a99a5f1293ebdc027b46ad9bc82b3166e0d791b",
  },
  "darwin-arm64": {
    url: `${RELEASE}/cloudflared-darwin-arm64.tgz`,
    archiveSha256: "898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60",
    sha256: "95b34a85e06aa1d11e3b62fc305fa41078f33db0774f9c6ef5a298f52b1ba9dc",
  },
};

export function cloudflaredRelease(platform: NodeJS.Platform, arch: string): Release {
  const target = platform === "win32" && arch === "arm64" ? "x64" : arch;
  const release = releases[`${platform}-${target}`];
  if (!release) throw new Error("Unsupported cloudflared platform");
  return { ...release };
}

type Options = { token: string; filesDir: string; signal: AbortSignal };
type Source = {
  release: Release;
  bundled: string | null;
  request: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
};

async function verified(file: string, sha256: string, signal: AbortSignal) {
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > MAX_BYTES || (!windows && stat.mode & 0o022)) return false;
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(file).stream()) {
    signal.throwIfAborted();
    hash.update(chunk);
  }
  return hash.digest("hex") === sha256;
}

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function binary({ release, bundled, request }: Source, filesDir: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (bundled && (await verified(bundled, release.sha256, signal))) return resolve(bundled);
  const dir = resolve(filesDir, ".cloudflared");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || (!windows && (stat.uid !== process.getuid?.() || stat.mode & 0o077))) {
    throw new Error("Unsafe cloudflared folder");
  }
  const file = join(dir, exeName("cloudflared"));
  if (await verified(file, release.sha256, signal)) return file;

  const response = await request(release.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Cloudflared download failed");
  }
  let bytes = await readCapped(response, MAX_BYTES);
  signal.throwIfAborted();
  if (!bytes) throw new Error("Cloudflared download too large");
  if (release.archiveSha256) {
    if (digest(bytes) !== release.archiveSha256) throw new Error("Invalid cloudflared archive");
    const files = await new Bun.Archive(bytes).files("cloudflared");
    const program = files.get("cloudflared");
    if (!program || program.size > MAX_BYTES) throw new Error("Missing cloudflared program");
    bytes = await program.bytes();
  }
  if (digest(bytes) !== release.sha256) throw new Error("Invalid cloudflared binary");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o700, signal });
    signal.throwIfAborted();
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return file;
}

async function untilExit(child: Bun.Subprocess, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const force = () => {
    if (windows && child.exitCode !== null) return;
    killTree(child.pid);
    child.kill("SIGKILL");
  };
  const shutdown = () => {
    if (windows) return force();
    child.kill("SIGTERM");
    timer = setTimeout(force, 3000);
  };
  process.once("exit", force);
  if (signal.aborted) shutdown();
  else signal.addEventListener("abort", shutdown, { once: true });
  try {
    await child.exited.catch(() => {});
  } finally {
    clearTimeout(timer);
    if (!windows) killTree(child.pid);
    signal.removeEventListener("abort", shutdown);
    process.removeListener("exit", force);
  }
}

export async function createCloudflared(options: Options, source: Source) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const env: Record<string, string> = { TUNNEL_TOKEN: options.token };
  const systemRoot = process.env.SYSTEMROOT ?? process.env.SystemRoot;
  if (windows && systemRoot) env.SYSTEMROOT = systemRoot;
  async function launch() {
    const bin = await binary(source, options.filesDir, signal);
    signal.throwIfAborted();
    const args = ["tunnel", "--config=", "--no-autoupdate", "--metrics", "127.0.0.1:0", "--grace-period", "2s", "run"];
    return Bun.spawn([bin, ...args], {
      cwd: dirname(bin),
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ...(windows ? { windowsHide: true } : { detached: true }),
    });
  }
  async function supervise(child: Bun.Subprocess | undefined) {
    let wait = FIRST_RESTART_MS;
    for (;;) {
      if (child) {
        const started = Date.now();
        await untilExit(child, signal);
        if (Date.now() - started > 60_000) wait = FIRST_RESTART_MS;
      }
      if (signal.aborted) return;
      await sleep(wait, undefined, { signal }).catch(() => {});
      if (signal.aborted) return;
      wait = Math.min(wait * 2, 30_000);
      child = await launch().catch(() => undefined);
    }
  }

  const first = await launch().catch(() => {
    if (signal.aborted) throw new DOMException("Cloudflared start canceled", "AbortError");
    throw new Error("Could not install or start cloudflared");
  });
  const done = supervise(first);
  return {
    stop() {
      controller.abort();
      return done;
    },
  };
}

export async function startCloudflared(options: Options): Promise<{ stop(): Promise<void> }> {
  return createCloudflared(options, {
    release: cloudflaredRelease(process.platform, process.arch),
    bundled: findSidecar("cloudflared") ?? (process.platform === "linux" ? "/usr/local/bin/cloudflared" : null),
    request: fetch,
  });
}
