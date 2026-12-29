import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  brotliCompress,
  brotliDecompressSync,
  constants,
  gunzipSync,
  gzip,
  zstdCompress,
  zstdDecompressSync,
} from "node:zlib";
import { eq, schema } from "@dougbot/db";
import { createAgent } from "@dougbot/engine";
import { Hono } from "hono";
import { createApp, createCachedTextFile } from "../src/app";
import { FILE_UPLOAD_PATH, MACHINE_UPLOAD_PATH, PORTAL_SEND_PATH } from "../src/http/body-limit";
import { createLocalizedPage } from "../src/http/page-lang";
import { createLogger } from "../src/logger";
import { createRealtime, pathnameOf, type SocketData } from "../src/realtime/ws";
import { browser, createTestServer, signUp, type TestServer } from "./harness";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const WEB_INDEX = readFileSync(join(REPO_ROOT, "apps/web/index.html"), "utf8");
const RESTORE_SH = join(REPO_ROOT, "deploy/backup/restore.sh");

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const zstdAsync = promisify(zstdCompress);

const tempDirs: string[] = [];
const servers: TestServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : (sorted[mid] ?? 0);
}

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Optimization 1: pathnameOf() parity, realtime routing, and benchmark", () => {
  test("matches new URL(u).pathname across 30+ absolute URL edge cases", () => {
    const cases = [
      "http://127.0.0.1:3000/api/app/channels?limit=50",
      "https://dougbot.app/api/ws?orgId=0193a2b4-0000-7000-8000-000000000000",
      "ws://127.0.0.1:3000/api/ws?orgId=abc",
      "wss://dougbot.app/api/machines/connect",
      "http://localhost:3000/",
      "http://localhost:3000",
      "http://localhost:3000?a=1&b=2",
      "http://localhost:3000#section",
      "http://example.com?redirect=/api/ws",
      "http://example.com#path/inside/hash",
      "http://[::1]:3000/api/ws?orgId=1",
      "https://[2001:db8::1]/a/b/c#frag",
      "https://[::1]",
      "http://user:pass@example.com:8080/a/b?q=1#f",
      "https://dougbot.app/assets/index-AbCd1234.js",
      "https://dougbot.app/api/v1.2/items",
      "https://dougbot.app/files/hello%20world.pdf",
      "https://dougbot.app/%20leading",
      "https://dougbot.app/a%2Fb/c",
      "https://dougbot.app/a//b///c",
      "http://example.com/a/./b",
      "http://example.com/a/../b",
      "http://example.com/a/.",
      "http://example.com/a/..",
      "http://example.com/a/%2e/b",
      "http://example.com/a/%2e%2e/b",
      "http://example.com/a/.%2e/b",
      "http://example.com/a/%2e./b",
      "http://example.com/a/%2E/b",
      "http://example.com/a/.hidden",
      "http://example.com/a\\b",
      "http://example.com\\a/b",
      "http://example.com/café",
      "http://example.com/a b",
      'http://example.com/a"b',
      "http://example.com/a<b>",
      "http://example.com/a^b",
      "http://example.com/a`b",
      "http://example.com/a{b}",
      "http://example.com/a\tb",
      "http://example.com/a\u0000b",
      "HTTP://EXAMPLE.COM/api/ws?x=1",
      "  http://example.com/api/ws  ",
      "http:///foo",
      "file:///tmp/example.txt",
    ];

    for (const url of cases) {
      expect({ url, got: pathnameOf(url) }).toEqual({ url, got: new URL(url).pathname });
    }
  });

  test("handles root-relative paths and throws on malformed URLs like new URL()", () => {
    const relativeCases = [
      "/",
      "/api/ws",
      "/api/ws?orgId=123#top",
      "/assets/app.js?v=1",
      "/a/../b?x=1",
      "/a/%2e%2e/b",
      "/café?lang=pt",
    ];
    for (const rel of relativeCases) {
      expect({ rel, got: pathnameOf(rel) }).toEqual({ rel, got: new URL(rel, "http://localhost").pathname });
    }

    for (const invalid of ["", "not-a-url", "http://", "http://?x=1", "//example.com/foo"]) {
      expect(() => pathnameOf(invalid)).toThrow();
      expect(() => new URL(invalid)).toThrow();
    }
  });

  test("upload timeout patterns match identically with pathnameOf() and realtime.fetch keeps non-upgrade /api/ws behavior", async () => {
    const uploadUrls = [
      "https://dougbot.app/api/app/organizations/org-1/artifacts/files?chunk=1",
      "https://dougbot.app/api/app/organizations/org-1/artifacts/art-1/files/batch",
      "https://dougbot.app/api/app/organizations/org-1/portal/send",
      "https://dougbot.app/api/machines/uploads/up-123?part=0",
      "https://dougbot.app/api/app/channels?limit=50",
    ];
    for (const url of uploadUrls) {
      const fast = pathnameOf(url);
      const std = new URL(url).pathname;
      expect(FILE_UPLOAD_PATH.test(fast)).toBe(FILE_UPLOAD_PATH.test(std));
      expect(PORTAL_SEND_PATH.test(fast)).toBe(PORTAL_SEND_PATH.test(std));
      expect(MACHINE_UPLOAD_PATH.test(fast)).toBe(MACHINE_UPLOAD_PATH.test(std));
    }

    const t = await createTestServer();
    servers.push(t);
    const realtime = createRealtime({
      db: t.db,
      auth: t.auth,
      config: t.config,
      pubsub: t.adapters.pubsub,
      presence: t.adapters.presence,
      rateLimiter: t.adapters.rateLimiter,
      log: createLogger("error"),
    });
    const fakeServer = { upgrade: () => false } as unknown as Bun.Server<SocketData>;

    // Regular HTTP request passes straight to `next`.
    let nextCalled = 0;
    const httpRes = await realtime.fetch(new Request("http://localhost:3000/api/health?verbose=1"), fakeServer, () => {
      nextCalled++;
      return new Response("ok", { status: 200 });
    });
    expect(nextCalled).toBe(1);
    expect(httpRes?.status).toBe(200);

    // Non-upgrade HTTP request to /api/ws still hits realtime.upgrade (401 without session), not `next`.
    const wsRes = await realtime.fetch(
      new Request("http://localhost:3000/api/ws?orgId=0193a2b4-0000-7000-8000-000000000000", {
        headers: { origin: "http://localhost:3000" },
      }),
      fakeServer,
      () => {
        nextCalled++;
        return new Response("unexpected", { status: 200 });
      },
    );
    expect(nextCalled).toBe(1);
    expect(wsRes?.status).toBe(401);
  });

  test("benchmark: BEFORE (new URL) vs AFTER (pathnameOf + GET skip)", () => {
    const normalUrls = [
      "http://127.0.0.1:3000/api/app/organizations/org-1/channels/ch-1/messages?limit=50",
      "https://dougbot.app/api/ws?orgId=0193a2b4-0000-7000-8000-000000000000",
      "https://dougbot.app/assets/index-AbCd1234.js",
      "http://localhost:3000/api/health",
      `https://dougbot.app/api/app/search?q=${"a".repeat(1024)}&orgId=org-1`,
    ];

    // Warmup JIT
    for (let i = 0; i < 20_000; i++) {
      const u = normalUrls[i % normalUrls.length] as string;
      new URL(u).pathname;
      pathnameOf(u);
    }

    const iters = 150_000;
    const beforeSingle: number[] = [];
    const afterSingle: number[] = [];
    const beforeGetPair: number[] = [];
    const afterGetPair: number[] = [];

    for (let run = 0; run < 5; run++) {
      let sink = 0;
      const ns0 = Bun.nanoseconds();
      for (let i = 0; i < iters; i++) sink += new URL(normalUrls[i % normalUrls.length] as string).pathname.length;
      const ns1 = Bun.nanoseconds();
      for (let i = 0; i < iters; i++) sink += pathnameOf(normalUrls[i % normalUrls.length] as string).length;
      const ns2 = Bun.nanoseconds();
      // Full GET path: BEFORE parsed URL twice (start.ts + ws.ts); AFTER skips start.ts and uses pathnameOf in ws.ts.
      for (let i = 0; i < iters; i++) {
        const u = normalUrls[i % normalUrls.length] as string;
        sink += new URL(u).pathname.length + new URL(u).pathname.length;
      }
      const ns3 = Bun.nanoseconds();
      for (let i = 0; i < iters; i++) {
        const u = normalUrls[i % normalUrls.length] as string;
        sink += pathnameOf(u).length;
      }
      const ns4 = Bun.nanoseconds();

      expect(sink).toBeGreaterThan(0);
      beforeSingle.push((ns1 - ns0) / iters);
      afterSingle.push((ns2 - ns1) / iters);
      beforeGetPair.push((ns3 - ns2) / iters);
      afterGetPair.push((ns4 - ns3) / iters);
    }

    const singleBeforeNs = median(beforeSingle);
    const singleAfterNs = median(afterSingle);
    const pairBeforeNs = median(beforeGetPair);
    const pairAfterNs = median(afterGetPair);
    console.log(
      `[bench:url] 1x new URL=${singleBeforeNs.toFixed(1)}ns -> pathnameOf=${singleAfterNs.toFixed(1)}ns (${(singleBeforeNs / singleAfterNs).toFixed(2)}x) | GET 2x new URL=${pairBeforeNs.toFixed(1)}ns -> 1x pathnameOf=${pairAfterNs.toFixed(1)}ns (${(pairBeforeNs / pairAfterNs).toFixed(2)}x)`,
    );
    expect(singleAfterNs).toBeLessThan(singleBeforeNs);
    expect(pairAfterNs).toBeLessThan(pairBeforeNs);
  });
});

describe("Optimization 2: lazy per-encoding localized HTML compression", () => {
  test("validates br, zstd, gzip, plain decompression, single-flight concurrency, invalidation, and missing file", async () => {
    const dir = makeTempDir("dougbot-w27-pagelang-");
    const indexPath = join(dir, "index.html");
    writeFileSync(indexPath, WEB_INDEX);

    const app = new Hono();
    const localized = createLocalizedPage(indexPath);
    app.get("/*", async (c) => (await localized(c)) ?? c.text("fallback", 200));

    const expectedPt = WEB_INDEX.replace('<html lang="en"', '<html lang="pt-BR"');

    // Concurrent cold requests for br share a single compression and return valid brotli.
    const [br1, br2] = await Promise.all([
      app.request("/docs", { headers: { "accept-language": "pt-BR", "accept-encoding": "br, zstd, gzip" } }),
      app.request("/docs", { headers: { "accept-language": "pt-BR", "accept-encoding": "br, zstd, gzip" } }),
    ]);
    expect(br1.headers.get("content-encoding")).toBe("br");
    expect(br1.headers.get("vary")).toContain("Accept-Encoding");
    expect(br1.headers.get("vary")).toContain("Accept-Language");
    const brBytes1 = new Uint8Array(await br1.arrayBuffer());
    const brBytes2 = new Uint8Array(await br2.arrayBuffer());
    expect(brBytes1).toEqual(brBytes2);
    expect(brotliDecompressSync(brBytes1).toString("utf8")).toBe(expectedPt);

    // zstd on demand
    const zstRes = await app.request("/docs", { headers: { "accept-language": "pt-BR", "accept-encoding": "zstd" } });
    expect(zstRes.headers.get("content-encoding")).toBe("zstd");
    expect(zstdDecompressSync(new Uint8Array(await zstRes.arrayBuffer())).toString("utf8")).toBe(expectedPt);

    // gzip on demand
    const gzRes = await app.request("/docs", { headers: { "accept-language": "pt-BR", "accept-encoding": "gzip" } });
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(new Uint8Array(await gzRes.arrayBuffer())).toString("utf8")).toBe(expectedPt);

    // plain (no Accept-Encoding)
    const plainRes = await app.request("/docs", { headers: { "accept-language": "pt-BR" } });
    expect(plainRes.headers.get("content-encoding")).toBeNull();
    expect(await plainRes.text()).toBe(expectedPt);

    // Updating index.html on disk invalidates all cached encodings.
    const updated = `${WEB_INDEX}<!-- v2 -->`;
    writeFileSync(indexPath, updated);
    const updatedBr = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "accept-encoding": "br" },
    });
    expect(brotliDecompressSync(new Uint8Array(await updatedBr.arrayBuffer())).toString("utf8")).toBe(
      updated.replace('<html lang="en"', '<html lang="pt-BR"'),
    );

    // Removing index.html returns null (fallback), never stale cache.
    unlinkSync(indexPath);
    const missing = await app.request("/docs", { headers: { "accept-language": "pt-BR", "accept-encoding": "br" } });
    expect(await missing.text()).toBe("fallback");
  });

  test("benchmark: BEFORE (eager zstd-19 + br-11 + gzip) vs AFTER (lazy single encoding at fast levels)", async () => {
    const largeHtml = `${WEB_INDEX}\n<script>window.__MANIFEST__=${JSON.stringify(
      Array.from({ length: 1200 }, (_, i) => ({ id: i, file: `/assets/chunk-${i}.js`, hash: `sha256-${i}` })),
    )};</script>\n`;

    async function eagerBaseline(html: string): Promise<number> {
      const plain = new TextEncoder().encode(html.replace('<html lang="en"', '<html lang="pt-BR"'));
      const t0 = performance.now();
      await Promise.all([
        zstdAsync(plain, { params: { [constants.ZSTD_c_compressionLevel]: 19 } }),
        brotliAsync(plain),
        gzipAsync(plain),
      ]);
      return performance.now() - t0;
    }

    async function lazyColdMs(html: string, acceptEncoding?: string): Promise<number> {
      const dir = makeTempDir("dougbot-w27-bench-lang-");
      const file = join(dir, "index.html");
      writeFileSync(file, html);
      const app = new Hono();
      const localized = createLocalizedPage(file);
      app.get("/", async (c) => (await localized(c)) ?? c.text("en"));
      const headers: Record<string, string> = { "accept-language": "pt-BR" };
      if (acceptEncoding) headers["accept-encoding"] = acceptEncoding;
      const t0 = performance.now();
      const res = await app.request("/", { headers });
      await res.arrayBuffer();
      return performance.now() - t0;
    }

    for (const [label, html] of [
      ["index.html (~26KB)", WEB_INDEX],
      ["large HTML (~100KB)", largeHtml],
    ] as const) {
      const beforeRuns: number[] = [];
      const afterBrRuns: number[] = [];
      const afterZstdRuns: number[] = [];
      const afterGzipRuns: number[] = [];
      const afterPlainRuns: number[] = [];

      for (let i = 0; i < 5; i++) {
        beforeRuns.push(await eagerBaseline(html));
        afterBrRuns.push(await lazyColdMs(html, "br, zstd, gzip"));
        afterZstdRuns.push(await lazyColdMs(html, "zstd"));
        afterGzipRuns.push(await lazyColdMs(html, "gzip"));
        afterPlainRuns.push(await lazyColdMs(html));
      }

      const b = median(beforeRuns);
      const br = median(afterBrRuns);
      const z = median(afterZstdRuns);
      const g = median(afterGzipRuns);
      const p = median(afterPlainRuns);
      console.log(
        `[bench:page-lang ${label}] BEFORE eager(all3)=${b.toFixed(2)}ms -> AFTER br=${br.toFixed(2)}ms (${(b / br).toFixed(1)}x), zstd=${z.toFixed(2)}ms (${(b / z).toFixed(1)}x), gzip=${g.toFixed(2)}ms (${(b / g).toFixed(1)}x), plain=${p.toFixed(2)}ms`,
      );
      expect(br).toBeLessThan(b);
      expect(z).toBeLessThan(b);
      expect(g).toBeLessThan(b);
    }
  });
});

describe("Optimization 3: cached index.html text in GET /s/:shareId", () => {
  test("caches index.html across repeated share previews, reloads on disk change, and 404s when missing", async () => {
    const dir = makeTempDir("dougbot-w27-share-");
    const indexPath = join(dir, "index.html");
    writeFileSync(indexPath, WEB_INDEX);

    // Direct unit check on createCachedTextFile: reloads on change and clears on delete.
    const reader = createCachedTextFile(indexPath);
    const first = await reader();
    expect(first).toBe(WEB_INDEX);
    expect(await reader()).toBe(first);

    // End-to-end GET /s/:shareId with real PGlite DB + webDir.
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    servers.push(t);
    const owner = browser(t);
    await signUp(owner, "ana@casa.test");
    const orgRes = (await (await owner("/api/app/organizations", { json: { name: "Casa" } })).json()) as {
      organization: { id: string };
    };
    const [user] = await t.db.select().from(schema.users).where(eq(schema.users.email, "ana@casa.test"));
    if (!user) throw new Error("expected user");
    const agent = await createAgent(
      t.db,
      user.id,
      orgRes.organization.id,
      { name: "Garimpo", handle: "garimpo", role: "Encontra oportunidades", instructions: "Leia os sinais." },
      { model: "claude-sonnet-5-5" },
    );
    const shareRes = await owner(`/api/app/organizations/${orgRes.organization.id}/marketplace/share`, {
      json: { agentId: agent.id },
    });
    expect(shareRes.status).toBe(200);
    const { shareId } = (await shareRes.json()) as { shareId: string };

    const appWithWeb = createApp({
      edition: "selfhost",
      version: "test",
      modules: [],
      pingDatabase: async () => {},
      webDir: dir,
      services: {
        db: t.db,
        auth: t.auth,
        config: t.config,
        adapters: t.adapters,
      },
    });

    // Repeated hits return the preview with injected metadata.
    const r1 = await appWithWeb.request(`/s/${shareId}`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("no-cache");
    const body1 = await r1.text();
    expect(body1).toContain("<title>Garimpo");
    expect(body1).toContain(`content="http://localhost:3000/s/${shareId}"`);

    const r2 = await appWithWeb.request(`/s/${shareId}`);
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe(body1);

    // Modifying index.html on disk refreshes the cached template automatically.
    await Bun.sleep(10);
    writeFileSync(indexPath, `${WEB_INDEX}\n<!-- updated-share-template -->`);
    const r3 = await appWithWeb.request(`/s/${shareId}`);
    expect(r3.status).toBe(200);
    const body3 = await r3.text();
    expect(body3).toContain("<!-- updated-share-template -->");
    expect(body3).toContain("<title>Garimpo");

    // Deleting index.html makes /s/:shareId fall through (404, never stale HTML).
    unlinkSync(indexPath);
    const r4 = await appWithWeb.request(`/s/${shareId}`);
    expect(r4.status).toBe(404);
    expect(await reader()).toBeNull();
  });

  test("benchmark: BEFORE (uncached disk read per share preview) vs AFTER (createCachedTextFile)", async () => {
    const dir = makeTempDir("dougbot-w27-share-bench-");
    const smallPath = join(dir, "index-small.html");
    const largePath = join(dir, "index-large.html");
    const largeHtml = `${WEB_INDEX}\n<!-- ${"x".repeat(100_000)} -->`;
    writeFileSync(smallPath, WEB_INDEX);
    writeFileSync(largePath, largeHtml);

    const N = 1_500;
    for (const [label, path] of [
      ["index.html (~26KB)", smallPath],
      ["large HTML (~126KB)", largePath],
    ] as const) {
      const reader = createCachedTextFile(path);
      // Warm once
      await reader();

      const beforeRuns: number[] = [];
      const afterRuns: number[] = [];
      for (let r = 0; r < 5; r++) {
        let len1 = 0;
        const t0 = performance.now();
        for (let i = 0; i < N; i++) {
          const f = Bun.file(path);
          if (await f.exists()) len1 += (await f.text()).length;
        }
        const t1 = performance.now();

        let len2 = 0;
        for (let i = 0; i < N; i++) {
          const txt = await reader();
          if (txt !== null) len2 += txt.length;
        }
        const t2 = performance.now();

        expect(len1).toBe(len2);
        beforeRuns.push(t1 - t0);
        afterRuns.push(t2 - t1);
      }

      const b = median(beforeRuns);
      const a = median(afterRuns);
      console.log(
        `[bench:share-index ${label} x${N}] BEFORE uncached=${b.toFixed(2)}ms -> AFTER cached=${a.toFixed(2)}ms (${(b / a).toFixed(2)}x)`,
      );
      expect(a).toBeLessThan(b);
    }
  });
});

describe("Optimization 4: parallel pg_restore --jobs in deploy/backup/restore.sh", () => {
  function runRestoreWithStubs(env: Record<string, string | undefined>) {
    const at = makeTempDir("dougbot-w27-restore-");
    const bin = join(at, "bin");
    const bucketDir = join(at, "bucket");
    const logFile = join(at, "pg_restore.args");
    mkdirSync(bin, { recursive: true });
    mkdirSync(bucketDir, { recursive: true });
    const dumpName = "dougbot-20261201-030000.dump";
    writeFileSync(join(bucketDir, dumpName), "dummy-custom-dump");

    const stubs: Record<string, string> = {
      rclone: [
        'case "$1" in',
        `  lsf) printf '%s\\n' '${dumpName}' ;;`,
        `  copyto) cp "${bucketDir}/${dumpName}" "$3" ;;`,
        "esac",
      ].join("\n"),
      psql: 'printf "0\\n"',
      pg_restore: ['if [ "$1" = "--list" ]; then exit 0; fi', `printf '%s\\n' "$@" > "${logFile}"`].join("\n"),
    };
    for (const [name, body] of Object.entries(stubs)) {
      const p = join(bin, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`);
      chmodSync(p, 0o755);
    }

    const childEnv: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      S3_BACKUP_BUCKET: "backups",
      DATABASE_URL: "postgres://dougbot:secret@127.0.0.1:5432/dougbot",
    };
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) childEnv[k] = v;
    }

    const res = Bun.spawnSync(["sh", RESTORE_SH, "20261201-030000"], { env: childEnv });
    const args = res.exitCode === 0 ? readFileSync(logFile, "utf8").trim().split("\n") : [];
    return { code: res.exitCode, out: res.stdout.toString() + res.stderr.toString(), args };
  }

  test("passes POSIX sh syntax check and uses --jobs without --single-transaction", () => {
    const syntax = Bun.spawnSync(["sh", "-n", RESTORE_SH]);
    expect(syntax.exitCode).toBe(0);

    const script = readFileSync(RESTORE_SH, "utf8");
    expect(script).not.toContain("--single-transaction");
    expect(script).toContain('--jobs="$jobs"');
  });

  test("defaults --jobs to clamped CPU count, honors valid RESTORE_JOBS, and safely falls back on invalid values", () => {
    // Unset RESTORE_JOBS -> min(availableParallelism(), 16)
    const def = runRestoreWithStubs({});
    expect({ code: def.code, out: def.out }).toMatchObject({ code: 0 });
    const expectedDefault = Math.min(availableParallelism(), 16);
    expect(def.args).toContain(`--jobs=${expectedDefault}`);
    expect(def.args).toContain("--exit-on-error");
    expect(def.args).toContain("--no-owner");
    expect(def.args).not.toContain("--single-transaction");

    // Explicit RESTORE_JOBS=6 and RESTORE_JOBS=24
    const six = runRestoreWithStubs({ RESTORE_JOBS: "6" });
    expect(six.code).toBe(0);
    expect(six.args).toContain("--jobs=6");

    const explicitHigh = runRestoreWithStubs({ RESTORE_JOBS: "24" });
    expect(explicitHigh.code).toBe(0);
    expect(explicitHigh.args).toContain("--jobs=24");

    // Empty RESTORE_JOBS="" falls back to auto-detected default
    const empty = runRestoreWithStubs({ RESTORE_JOBS: "" });
    expect(empty.code).toBe(0);
    expect(empty.args).toContain(`--jobs=${expectedDefault}`);

    // Invalid RESTORE_JOBS values never fail disaster recovery; fall back to --jobs=1
    for (const bad of ["0", "-4", "abc", "04"]) {
      const res = runRestoreWithStubs({ RESTORE_JOBS: bad });
      expect({ bad, code: res.code, args: res.args }).toMatchObject({ bad, code: 0 });
      expect(res.args).toContain("--jobs=1");
      expect(res.out).toContain("is not a positive integer, using 1");
    }
  });
});
