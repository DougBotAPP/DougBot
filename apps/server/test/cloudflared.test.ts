import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflaredRelease, createCloudflared, startCloudflared } from "../src/cloudflared";

const posix = process.platform !== "win32";
const token = "fake-tunnel-token";
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

type Source = Parameters<typeof createCloudflared>[1];
type Start = { pid: number; env: string[]; tokenHash: string; args: string[] };

function pendingDownload() {
  const pending = Promise.withResolvers<AbortSignal>();
  const request: Source["request"] = async (_url, { signal }) => {
    pending.resolve(signal);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  };
  return { request, started: pending.promise };
}

function fixture(mode: "normal" | "stubborn" = "normal", killAfterMs?: number) {
  const filesDir = mkdtempSync(join(tmpdir(), "dougbot-cloudflared-"));
  cleanup.push(() => rmSync(filesDir, { recursive: true, force: true }));
  const controller = new AbortController();
  const options = { filesDir, signal: controller.signal, token, killAfterMs };
  const log = join(filesDir, "starts.jsonl");
  const dir = join(filesDir, ".cloudflared");
  const file = join(dir, posix ? "cloudflared" : "cloudflared.exe");
  const program = `#!${process.execPath}
const token = process.env.TUNNEL_TOKEN || "";
const tokenHash = require("node:crypto").createHash("sha256").update(token).digest("hex");
const args = process.argv.slice(2).map(arg => token && arg.includes(token) ? "leaked" : arg);
if (${JSON.stringify(mode)} === "stubborn") process.on("SIGTERM", () => {});
const start = { pid: process.pid, env: Object.keys(process.env), tokenHash, args };
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(start) + "\\n");
setInterval(() => {}, 1000);
`;
  const release = { url: "https://example.invalid/cloudflared", sha256: sha256(program) };
  const downloads: string[] = [];
  const source: Source = {
    release,
    bundled: null,
    request: async (url) => {
      downloads.push(url);
      return new Response(program);
    },
  };
  const start = async (over: Partial<Source> = {}) => {
    const service = await createCloudflared(options, { ...source, ...over });
    cleanup.push(service.stop);
    return service;
  };
  const starts = (): Start[] =>
    existsSync(log)
      ? // Whole lines only: the fake may be halfway through writing the last one.
        readFileSync(log, "utf8")
          .split("\n")
          .slice(0, -1)
          .map((line) => JSON.parse(line))
      : [];
  const started = async (index: number) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const entry = starts()[index];
      if (entry) return entry;
      await Bun.sleep(10);
    }
    throw new Error("Fake cloudflared did not start");
  };
  return { start, started, starts, options, controller, downloads, release, program, dir, file };
}

test("desktop release assets and Docker checksums match for both Linux architectures", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "../../../Dockerfile"), "utf8");
  for (const [platform, arch, asset] of [
    ["linux", "x64", "linux-amd64"],
    ["linux", "arm64", "linux-arm64"],
    ["darwin", "x64", "darwin-amd64.tgz"],
    ["darwin", "arm64", "darwin-arm64.tgz"],
    ["win32", "x64", "windows-amd64.exe"],
    ["win32", "arm64", "windows-amd64.exe"],
  ] as const) {
    const release = cloudflaredRelease(platform, arch);
    expect(release.url).toMatch(/^https:\/\/github.com\/cloudflare\/cloudflared\/releases\/download\/\d+\.\d+\.\d+\//);
    expect(release.url.endsWith(`/cloudflared-${asset}`)).toBe(true);
    expect(release.sha256).toMatch(/^[a-f0-9]{64}$/);
    if (platform === "darwin") expect(release.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    else expect(release.archiveSha256).toBeUndefined();
    if (platform === "linux") {
      expect(dockerfile).toContain(release.url.replace(asset, `\${target}`));
      expect(dockerfile).toContain(`${asset.slice(6)}) target=${asset}; sha=${release.sha256}`);
    }
  }
  expect(dockerfile).toContain(`echo "\${sha}  /usr/local/bin/cloudflared" | sha256sum -c -`);
  expect(cloudflaredRelease("win32", "arm64")).toEqual(cloudflaredRelease("win32", "x64"));
  expect(() => cloudflaredRelease("linux", "ia32")).toThrow("Unsupported");
});

test("a canceled start never downloads or starts a process, and never forwards the abort reason", async () => {
  const fake = fixture();
  fake.controller.abort(new Error(token));
  await expect(startCloudflared(fake.options)).rejects.toThrow("Cloudflared start canceled");
  expect(existsSync(fake.dir)).toBe(false);
});

test("aborting an in-flight download cancels the request and leaves no partial file", async () => {
  const fake = fixture();
  const download = pendingDownload();
  const starting = fake.start({ request: download.request });
  const signal = await download.started;
  fake.controller.abort(new Error(token));
  expect(signal.aborted).toBe(true);
  await expect(starting).rejects.toThrow("Cloudflared start canceled");
  expect(readdirSync(fake.dir)).toEqual([]);
});

test("untrusted downloads, archive members and errors never reach the cache or the caller", async () => {
  const fake = fixture();
  const archive = await new Bun.Archive({ "nested/cloudflared": fake.program }, { compress: "gzip" }).bytes();
  const corrupt = await new Bun.Archive({ cloudflared: "wrong" }, { compress: "gzip" }).bytes();
  for (const attempt of [
    { request: async () => Promise.reject(new Error(token)) },
    { request: async () => new Response(token, { status: 404 }) },
    { request: async () => new Response("wrong binary") },
    { request: async () => new Response(fake.program, { headers: { "content-length": "90000000" } }) },
    ...[archive, corrupt].map((body) => ({
      release: { ...fake.release, archiveSha256: sha256(body) },
      request: async () => new Response(body),
    })),
  ]) {
    await expect(fake.start(attempt)).rejects.toThrow(/^Could not install or start cloudflared$/);
    expect(readdirSync(fake.dir)).toEqual([]);
  }
  expect(fake.starts()).toEqual([]);
});

test.if(posix)("a private cache may not be redirected into another folder", async () => {
  const fake = fixture();
  symlinkSync(fake.options.filesDir, fake.dir);
  await expect(fake.start()).rejects.toThrow();
  expect(fake.downloads).toEqual([]);
});

test.if(posix)("a launch failure rejects startup without retrying or disclosing the child environment", async () => {
  const fake = fixture();
  const bundled = join(fake.options.filesDir, "not-executable");
  writeFileSync(bundled, fake.program, { mode: 0o600 });
  await expect(fake.start({ bundled })).rejects.toThrow(/^Could not install or start cloudflared$/);
  expect(fake.downloads).toEqual([]);
  expect(fake.starts()).toEqual([]);
});

test.if(posix)("a verified bundle needs no cache and gets only the token, never in argv", async () => {
  const fake = fixture();
  const bundled = join(fake.options.filesDir, "bundled");
  writeFileSync(bundled, fake.program, { mode: 0o755 });
  const service = await fake.start({ bundled });
  const child = await fake.started(0);
  expect(child.env).toEqual(["TUNNEL_TOKEN"]);
  expect(child.tokenHash).toBe(sha256(token));
  expect(child.args).toEqual([
    "tunnel",
    "--config=",
    "--no-autoupdate",
    "--metrics",
    "127.0.0.1:0",
    "--grace-period",
    "2s",
    "run",
  ]);
  expect(fake.downloads).toEqual([]);
  expect(existsSync(fake.dir)).toBe(false);
  await Promise.all([service.stop(), service.stop()]);
  expect(() => process.kill(child.pid, 0)).toThrow();
});

test.if(posix)("stop waits for a child that ignores SIGTERM to be killed", async () => {
  const fake = fixture("stubborn", 200);
  const service = await fake.start();
  const child = await fake.started(0);
  await service.stop();
  expect(() => process.kill(child.pid, 0)).toThrow();
  expect(fake.starts()).toHaveLength(1);
});

test.if(posix)("macOS checks both hashes and installs only the named program, reusing a checked cache", async () => {
  const fake = fixture();
  const body = await new Bun.Archive({ cloudflared: fake.program, extra: "ignored" }, { compress: "gzip" }).bytes();
  const request = async () => new Response(body);
  await expect(
    fake.start({ release: { ...fake.release, archiveSha256: sha256("corrupt") }, request }),
  ).rejects.toThrow();
  expect(readdirSync(fake.dir)).toEqual([]);
  const installed = await fake.start({ release: { ...fake.release, archiveSha256: sha256(body) }, request });
  await fake.started(0);
  await installed.stop();
  expect(readdirSync(fake.dir)).toEqual(["cloudflared"]);
  expect(statSync(fake.dir).mode & 0o777).toBe(0o700);
  expect(statSync(fake.file).mode & 0o777).toBe(0o700);
  expect(readFileSync(fake.file, "utf8")).toBe(fake.program);
  await fake.start();
  await fake.started(1);
  expect(fake.downloads).toEqual([]);
});

test.if(posix)("crashes back off, recheck the binary before each restart and stop on abort", async () => {
  const fake = fixture();
  const bundled = join(fake.options.filesDir, "wrong-version");
  writeFileSync(bundled, "wrong", { mode: 0o755 });
  const service = await fake.start({ bundled });
  const first = await fake.started(0);
  expect(fake.downloads).toEqual([fake.release.url]);
  writeFileSync(fake.file, "tampered");
  const crash = Date.now();
  process.kill(first.pid, "SIGKILL");
  const second = await fake.started(1);
  expect(Date.now() - crash).toBeGreaterThanOrEqual(450);
  expect(fake.downloads).toHaveLength(2);
  const again = Date.now();
  process.kill(second.pid, "SIGTERM");
  const third = await fake.started(2);
  expect(Date.now() - again).toBeGreaterThanOrEqual(950);
  expect(fake.downloads).toHaveLength(2);
  fake.controller.abort();
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(third.pid, 0);
    } catch {
      break;
    }
    await Bun.sleep(10);
  }
  expect(() => process.kill(third.pid, 0)).toThrow();
  await service.stop();
});

test.if(posix)("stopping during a restart cancels the pending download and awaits cleanup", async () => {
  const fake = fixture();
  const bundled = join(fake.options.filesDir, "bundled");
  writeFileSync(bundled, fake.program, { mode: 0o755 });
  const download = pendingDownload();
  const service = await fake.start({ bundled, request: download.request });
  const first = await fake.started(0);
  rmSync(bundled);
  process.kill(first.pid, "SIGKILL");
  const signal = await download.started;
  await service.stop();
  expect(signal.aborted).toBe(true);
  expect(fake.starts()).toHaveLength(1);
  expect(readdirSync(fake.dir)).toEqual([]);
});
