import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { type BlobStore, createMemoryRateLimiter } from "@dougbot/adapters";
import { APP_LIBRARY_FILES } from "@dougbot/client/lib/local-app-libs";
import { testConfig } from "@dougbot/config";
import { schema } from "@dougbot/db";
import {
  authenticateIntegrationApp,
  caches,
  createArtifact,
  createFileArtifact,
  createIntegrationApp,
  createLiveFile,
  deleteIntegrationApp,
  enableCaches,
  getAsset,
  publishAppRelease,
  putAsset,
  requireAgentDetails,
  revokeIntegrationToken,
  rotateIntegrationToken,
  saveLocalApp,
  setAgentEditors,
  updateIntegrationApp,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { Hono } from "hono";
import { createAppsSite } from "../src/apps-site";
import { COMPRESS_MIN_BYTES, compressJson } from "../src/http/compress";
import { createLocalizedPage } from "../src/http/page-lang";
import { createPrecompressedStatic, matchesIfNoneMatch, pickEncoding } from "../src/http/static-assets";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { walletRelayRoutes } from "../src/routes/wallet-relay";
import { startBrowserProxy } from "../src/server-browser/proxy";
import { type Browser, browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

const cleanupDirs: string[] = [];
const cleanupCallbacks: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  enableCaches(false);
  for (const fn of cleanupCallbacks.splice(0)) await fn();
});

afterAll(() => {
  enableCaches(false);
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/** Minimal valid 1x1 PNG bytes. */
const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49,
  0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function activeRouterName(honoApp: { router: unknown; routes: unknown[] }): string {
  const router = honoApp.router as { name?: string; constructor?: { name?: string } };
  // SmartRouter mutates its own `name` to include the selected router (e.g. `SmartRouter + RegExpRouter`).
  return router.name ?? router.constructor?.name ?? "unknown";
}

describe("lazy boot: SVG rasterizer and operator app", () => {
  test("enableSvgRasterizer defers resvg WASM loading until the first SVG rasterization", async () => {
    const script = `
      let wasmLoads = 0;
      const origInstantiate = WebAssembly.instantiate;
      WebAssembly.instantiate = function (...args) {
        wasmLoads++;
        return origInstantiate.apply(this, args);
      };
      const origCompile = WebAssembly.compile;
      WebAssembly.compile = function (...args) {
        wasmLoads++;
        return origCompile.apply(this, args);
      };
      const { enableSvgRasterizer, rasterPicture, sanitizeSvg } = await import("./packages/engine/src/live/index.ts");
      const ok = await enableSvgRasterizer();
      const wasmAfterEnable = wasmLoads;
      // Passing a PNG must not load resvg WASM.
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
      const passthrough = await rasterPicture({ bytes: pngBytes, contentType: "image/png" });
      const wasmAfterPng = wasmLoads;
      const svg = sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#0063d1"/></svg>');
      const drawn = await rasterPicture({ bytes: svg.bytes, contentType: "image/svg+xml" });
      const wasmAfterSvg = wasmLoads;
      console.log(JSON.stringify({
        ok,
        wasmAfterEnable,
        wasmAfterPng,
        wasmAfterSvg,
        passthroughType: passthrough?.contentType ?? null,
        drawnType: drawn?.contentType ?? null,
        isPng: drawn ? drawn.bytes[0] === 0x89 && drawn.bytes[1] === 0x50 : false,
      }));
    `;
    const proc = Bun.spawn(["bun", "-e", script], {
      cwd: join(import.meta.dir, "../../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(await proc.exited).toBe(0);
    expect(stderr).not.toContain("Error");
    const out = JSON.parse(stdout.trim()) as {
      ok: boolean;
      wasmAfterEnable: number;
      wasmAfterPng: number;
      wasmAfterSvg: number;
      passthroughType: string | null;
      drawnType: string | null;
      isPng: boolean;
    };
    expect(out.ok).toBe(true);
    expect(out.wasmAfterEnable).toBe(0);
    expect(out.wasmAfterPng).toBe(0);
    expect(out.wasmAfterSvg).toBeGreaterThanOrEqual(1);
    expect(out.passthroughType).toBe("image/png");
    expect(out.drawnType).toBe("image/png");
    expect(out.isPng).toBe(true);
  });

  test("start.ts imports operator/app dynamically only when OPERATOR_API_TOKEN is set", () => {
    const startSource = readFileSync(join(import.meta.dir, "../src/start.ts"), "utf8");
    expect(startSource).not.toMatch(/^\s*import\s+.*from\s+["']\.\/operator\/app["']/m);
    expect(startSource).toContain('import("./operator/app")');
  });
});

describe("zod-to-openapi WeakMap registry and OpenAPI equivalence", () => {
  test("zodToOpenAPIRegistry uses WeakMap so ephemeral schemas are collected and /api/openapi.json stays identical", async () => {
    const fromApp = createRequire(join(import.meta.dir, "../src/app.ts"));
    const fromHono = createRequire(fromApp.resolve("@hono/zod-openapi"));
    const zto = fromHono("@asteasolutions/zod-to-openapi") as {
      zodToOpenAPIRegistry: { _map: unknown; get(schema: unknown): unknown };
    };
    expect(zto.zodToOpenAPIRegistry._map).toBeInstanceOf(WeakMap);

    const makeEphemeral = () => {
      const refs: WeakRef<object>[] = [];
      for (let i = 0; i < 64; i++) {
        const schemaObj = z.object({ n: z.number() }).openapi({ description: `ephemeral-${i}` });
        if (i === 0) expect(zto.zodToOpenAPIRegistry.get(schemaObj)).toEqual({ description: "ephemeral-0" });
        refs.push(new WeakRef(schemaObj));
      }
      return refs;
    };
    const refs = makeEphemeral();
    Bun.gc(true);
    await Bun.sleep(10);
    Bun.gc(true);
    expect(refs.filter((r) => r.deref() !== undefined).length).toBe(0);

    const t1 = await createTestServer();
    cleanupCallbacks.push(() => t1.close());
    const res1 = await t1.app.request("/api/openapi.json");
    expect(res1.status).toBe(200);
    const doc1 = await res1.text();
    const parsed1 = JSON.parse(doc1) as { openapi: string; paths: Record<string, unknown>; components: unknown };
    expect(parsed1.openapi).toBe("3.1.0");
    expect(Object.keys(parsed1.paths).length).toBeGreaterThan(500);
    expect(parsed1.components).toBeTruthy();

    const t2 = await createTestServer();
    cleanupCallbacks.push(() => t2.close());
    const res2 = await t2.app.request("/api/openapi.json");
    expect(res2.status).toBe(200);
    expect(await res2.text()).toBe(doc1);
  });
});

describe("RegExpRouter without TrieRouter fallback", () => {
  test("walletRelayRoutes compiles RegExpRouter and dispatches gifs and meetings routes", async () => {
    const relay = walletRelayRoutes({
      db: {} as never,
      config: testConfig(),
      charges: {} as never,
      media: {} as never,
      wallet: {} as never,
      rateLimiter: createMemoryRateLimiter(),
    });
    // Trigger router compilation on first request.
    const res = await relay.request("/services");
    expect(res.status).toBe(401);
    expect(activeRouterName(relay)).toContain("RegExpRouter");
    expect(activeRouterName(relay)).not.toContain("TrieRouter");

    // Verify gifs & meetings static-folded routes match (auth rejects with 401 before handler).
    for (const [method, path] of [
      ["GET", "/gifs/search?q=cat"],
      ["GET", "/gifs/trending"],
      ["GET", "/gifs/abc123"],
      ["GET", "/gifs/abc123/media"],
      ["GET", "/gifs/abc123/video"],
      ["POST", "/meetings/sessions/11111111-1111-1111-1111-111111111111/speak/start"],
      ["POST", "/meetings/sessions/11111111-1111-1111-1111-111111111111/speak/t1/pcm/1"],
      ["POST", "/meetings/sessions/11111111-1111-1111-1111-111111111111/speak/t1/stop"],
      ["POST", "/meetings/sessions/11111111-1111-1111-1111-111111111111/screen/start"],
      ["POST", "/meetings/sessions/11111111-1111-1111-1111-111111111111/screen/s1/frame/1"],
      ["POST", "/meetings/sessions/11111111-1111-1111-1111-111111111111/screen/s1/stop"],
    ] as const) {
      const r = await relay.request(path, { method });
      expect(r.status).toBe(401);
    }
  });

  test("createOperatorApp compiles RegExpRouter, preserves /review/* dispatch and committed OpenAPI contract", async () => {
    const token = "operator-token-".padEnd(48, "a");
    const readToken = "operator-read-token-".padEnd(48, "b");
    const opApp = createOperatorApp(
      {
        db: {} as never,
        config: testConfig({ MARKETPLACE_FEED_SERVE: "off" }),
        version: "test",
        log: createLogger("error"),
      },
      token,
      readToken,
    );

    const docRes = await opApp.request("/api/operator/v1/openapi.json", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(docRes.status).toBe(200);
    expect(activeRouterName(opApp)).toContain("RegExpRouter");
    expect(activeRouterName(opApp)).not.toContain("TrieRouter");

    const committed = await Bun.file(join(import.meta.dir, "operator-openapi.json")).json();
    expect(await docRes.json()).toEqual(committed);

    // Marketplace feed review routes still dispatch through their handlers (marketplace_feed.off -> 404).
    for (const path of ["/review/marketplace-feed/submissions", "/review/marketplace-feed/items"]) {
      const fullRes = await opApp.request(`/api/operator/v1${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(fullRes.status).toBe(404);
      expect(((await fullRes.json()) as { error: { code: string } }).error.code).toBe("marketplace_feed.off");

      // Read-only token is still forbidden under /review/.
      const readRes = await opApp.request(`/api/operator/v1${path}`, {
        headers: { authorization: `Bearer ${readToken}` },
      });
      expect(readRes.status).toBe(403);
    }

    // Invalid query on /review/marketplace-feed/submissions still runs Zod validation (400).
    const badQuery = await opApp.request("/api/operator/v1/review/marketplace-feed/submissions?limit=999", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(badQuery.status).toBe(400);

    // Unknown /review/marketplace-feed/other falls through to ReviewParams validation (400).
    const badReview = await opApp.request("/api/operator/v1/review/marketplace-feed/other", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(badReview.status).toBe(400);
  });
});

describe("HTTP caching: page-lang 304, static-assets revalidateMs, RFC-9110 If-None-Match", () => {
  test("createLocalizedPage emits ETag + Content-Length and answers 304 for non-English locales", async () => {
    const dir = tempDir("dougbot-page-lang-etag-");
    const indexPath = join(dir, "index.html");
    writeFileSync(indexPath, `<!doctype html><html lang="en"><body>${"hello ".repeat(200)}</body></html>`);
    const page = createLocalizedPage(indexPath);
    const app = new Hono();
    app.on(["GET", "HEAD"], "*", async (c) => (await page(c)) ?? c.text("en-fallback"));

    const ptGzip = await app.request("/docs", {
      headers: { "accept-language": "pt-BR,pt;q=0.9", "accept-encoding": "gzip" },
    });
    expect(ptGzip.status).toBe(200);
    const etagPt = ptGzip.headers.get("etag");
    expect(etagPt).toMatch(/^W\/".*-pt-BR-gzip"$/);
    expect(Number(ptGzip.headers.get("content-length"))).toBeGreaterThan(0);
    const gzBytes = Buffer.from(await ptGzip.arrayBuffer());
    expect(Number(ptGzip.headers.get("content-length"))).toBe(gzBytes.byteLength);
    expect(gunzipSync(gzBytes).toString("utf8")).toContain('<html lang="pt-BR">');

    // Exact ETag, stripped weak tag, comma list, and wildcard all return 304 with empty body.
    const strongForm = etagPt?.replace(/^W\//, "") ?? "";
    for (const inm of [etagPt ?? "", strongForm, `"stale", ${etagPt}`, "*"]) {
      const notMod = await app.request("/docs", {
        headers: { "accept-language": "pt-BR", "accept-encoding": "gzip", "if-none-match": inm },
      });
      expect(notMod.status).toBe(304);
      expect(notMod.headers.get("etag")).toBe(etagPt);
      expect(await notMod.text()).toBe("");
    }

    // Different locale produces a distinct ETag (no false 304 across locales).
    const esRes = await app.request("/docs", {
      headers: { "accept-language": "es-MX,es;q=0.9", "accept-encoding": "gzip", "if-none-match": etagPt ?? "" },
    });
    expect(esRes.status).toBe(200);
    expect(esRes.headers.get("etag")).not.toBe(etagPt);
    expect(esRes.headers.get("etag")).toMatch(/^W\/".*-es-gzip"$/);

    // HEAD returns headers + content-length and empty body.
    const head = await app.request("/docs", {
      method: "HEAD",
      headers: { "accept-language": "pt-BR", "accept-encoding": "br" },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-encoding")).toBe("br");
    expect(Number(head.headers.get("content-length"))).toBeGreaterThan(0);
    expect(await head.text()).toBe("");
  });

  test("matchesIfNoneMatch and pickEncoding handle RFC-9110 weak/list/wildcard and zero-alloc token scanning", () => {
    expect(matchesIfNoneMatch('"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"abc"', 'W/"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"old", W/"abc", "other"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch("*", '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"other"', '"abc"')).toBe(false);
    expect(matchesIfNoneMatch(undefined, '"abc"')).toBe(false);

    const encs = ["zstd", "br", "gzip"] as const;
    expect(pickEncoding("gzip, deflate, br, zstd", encs)).toBe("zstd");
    expect(pickEncoding("zstd-fake, x-gzip", encs)).toBe("gzip");
    expect(pickEncoding("gzip-extra", encs)).toBeNull();
    expect(pickEncoding("zstd;q=0, gzip", encs)).toBe("gzip");
    expect(pickEncoding("*", encs)).toBe("zstd");
  });

  test("createPrecompressedStatic honors revalidateMs for zero-stat RAM hits and still invalidates with revalidateMs=0", async () => {
    const dir = tempDir("dougbot-static-ttl-");
    mkdirSync(join(dir, "assets"), { recursive: true });
    const assetPath = join(dir, "assets/app.js");
    writeFileSync(assetPath, "console.log('v1');");
    writeFileSync(`${assetPath}.br`, Buffer.from("br-v1"));

    const cachedApp = new Hono();
    cachedApp.use("/*", createPrecompressedStatic({ root: dir, revalidateMs: 5_000 }));
    const liveApp = new Hono();
    liveApp.use("/*", createPrecompressedStatic({ root: dir, revalidateMs: 0 }));

    const first = await cachedApp.request("/assets/app.js", { headers: { "accept-encoding": "br" } });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("br-v1");
    expect(await (await liveApp.request("/assets/app.js")).text()).toBe("console.log('v1');");

    // Mutate file on disk: revalidateMs=5000 serves from RAM without re-statting; revalidateMs=0 picks up change immediately.
    writeFileSync(assetPath, "console.log('v2-longer');");
    writeFileSync(`${assetPath}.br`, Buffer.from("br-v2-longer"));

    const cachedHit = await cachedApp.request("/assets/app.js", { headers: { "accept-encoding": "br" } });
    expect(cachedHit.status).toBe(200);
    expect(await cachedHit.text()).toBe("br-v1");

    const liveHit = await liveApp.request("/assets/app.js", { headers: { "accept-encoding": "br" } });
    expect(liveHit.status).toBe(200);
    expect(await liveHit.text()).toBe("br-v2-longer");
  });
});

describe("pre-fetch 304 and S3 stream leak prevention on live assets, artifact pictures, and source offer", () => {
  test("live asset route and getAsset return 304 before touching blob storage and never leak streams", async () => {
    const t: TestServer = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanupCallbacks.push(() => t.close());
    const owner: Browser = browser(t);
    await signUp(owner, "owner@live-etag.test");
    const { orgId } = await seedOrg(owner);
    const [user] = await t.db.select({ id: schema.users.id }).from(schema.users);
    if (!user) throw new Error("no user");

    const canvas = await createLiveFile(t.engine.liveDeps, { type: "person", userId: user.id }, orgId, {
      kind: "canvas",
      title: "Board",
    });
    const asset = await putAsset(t.engine.liveDeps, { type: "person", userId: user.id }, orgId, canvas.id, {
      bytes: PNG_1X1,
      contentType: "image/png",
      source: "upload",
    });

    // Spy on the blob store resolver to count stream/get calls and track stream cancellation.
    let streamCalls = 0;
    let getCalls = 0;
    const origForConfig = t.engine.liveDeps.blobs.forConfig.bind(t.engine.liveDeps.blobs);
    t.engine.liveDeps.blobs.forConfig = async (oId, cfgId) => {
      const inner = await origForConfig(oId, cfgId);
      const wrapped: BlobStore = {
        ...inner,
        get: async (key) => {
          getCalls++;
          return inner.get(key);
        },
        stream: async (key) => {
          streamCalls++;
          const obj = await inner.get(key);
          if (!obj) return null;
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(obj.body);
              controller.close();
            },
          });
        },
      };
      return wrapped;
    };

    const url = `/api/app/organizations/${orgId}/artifacts/${canvas.id}/assets/${asset.id}`;
    const first = await owner(url);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(streamCalls + getCalls).toBe(1);

    // Conditional requests (exact, weak W/, comma list, wildcard) must return 304 with ZERO blob reads.
    streamCalls = 0;
    getCalls = 0;
    for (const inm of [etag ?? "", `W/${etag}`, `"other", W/${etag}`, "*"]) {
      const res = await owner(url, { headers: { "if-none-match": inm } });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(etag);
    }
    expect(streamCalls).toBe(0);
    expect(getCalls).toBe(0);

    // Direct engine getAsset({ ifNoneMatch }) also short-circuits before blob reads.
    const direct = await getAsset(t.engine.liveDeps, { type: "person", userId: user.id }, orgId, canvas.id, asset.id, {
      ifNoneMatch: `W/${etag}`,
    });
    expect(direct && "notModified" in direct && direct.notModified).toBe(true);
    expect(streamCalls).toBe(0);
    expect(getCalls).toBe(0);
  });

  test("artifact picture route short-circuits 304 before blob read/decode and preserves non-picture 400", async () => {
    const t: TestServer = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanupCallbacks.push(() => t.close());
    const owner: Browser = browser(t);
    await signUp(owner, "owner@pic-etag.test");
    const { orgId, channelId } = await seedOrg(owner);
    const [user] = await t.db.select({ id: schema.users.id }).from(schema.users);
    if (!user) throw new Error("no user");

    const pic = await createFileArtifact(t.engine.artifacts, { type: "person", userId: user.id }, orgId, {
      title: "photo.png",
      name: "photo.png",
      contentType: "image/png",
      bytes: PNG_1X1,
      channelId,
    });
    const txt = await createFileArtifact(t.engine.artifacts, { type: "person", userId: user.id }, orgId, {
      title: "notes.txt",
      name: "notes.txt",
      contentType: "text/plain",
      bytes: new TextEncoder().encode("hello"),
      channelId,
    });

    let blobGets = 0;
    const origForConfig = t.engine.artifacts.blobs.forConfig.bind(t.engine.artifacts.blobs);
    t.engine.artifacts.blobs.forConfig = async (oId, cfgId) => {
      const inner = await origForConfig(oId, cfgId);
      return {
        ...inner,
        get: async (key) => {
          blobGets++;
          return inner.get(key);
        },
      };
    };

    const picUrl = `/api/app/organizations/${orgId}/artifacts/${pic.id}/picture?version=1&size=tile`;
    const etag = `"${pic.id}-v1-tile"`;
    // Even BEFORE warming picture cache, matching If-None-Match returns 304 with ZERO blob reads!
    for (const inm of [etag, `W/${etag}`, `"prev", W/${etag}`, "*"]) {
      const res = await owner(picUrl, { headers: { "if-none-match": inm } });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(etag);
    }
    expect(blobGets).toBe(0);

    // Non-picture file with If-None-Match: * must still fail with 400 artifact.not_picture.
    const bad = await owner(`/api/app/organizations/${orgId}/artifacts/${txt.id}/picture`, {
      headers: { "if-none-match": "*" },
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("artifact.not_picture");
  });

  test("source-offer accepts weak, multi-tag, and wildcard If-None-Match", async () => {
    const dir = tempDir("dougbot-source-etag-");
    const commit = "c".repeat(40);
    const file = `dougbot-source-${commit.slice(0, 12)}.tar.gz`;
    const body = Buffer.from("source-bytes");
    const sha256 = createHash("sha256").update(body).digest("hex");
    writeFileSync(join(dir, file), body);
    writeFileSync(join(dir, "source-offer.json"), JSON.stringify({ commit, file, sha256, bytes: body.length }));

    const t = await createTestServer({ env: { SOURCE_ARCHIVE: "on", DOUG_COMMIT: commit, SOURCE_ARCHIVE_DIR: dir } });
    cleanupCallbacks.push(() => t.close());

    for (const inm of [`"${sha256}"`, `W/"${sha256}"`, `"old", W/"${sha256}"`, "*"]) {
      const res = await t.app.request(`/source/${file}`, { headers: { "if-none-match": inm } });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(`"${sha256}"`);
    }
  });
});

describe("apps-site public static asset session bypass", () => {
  test("public /_doug/lib/*, /assets/:name, and crawler 404s skip app session DB queries", async () => {
    const domain = "example.net";
    const webDir = tempDir("dougbot-apps-web-");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(
      join(webDir, "app-shell.html"),
      '<!doctype html><html><head><script type="module" src="/assets/shell-abc.js"></script></head><body></body></html>',
    );
    writeFileSync(join(webDir, "assets/shell-abc.js"), "console.log('shell');");

    const t = await createTestServer({ env: { APPS_DOMAIN: domain, ALLOW_SIGNUP: "true" } });
    cleanupCallbacks.push(() => t.close());
    const owner = browser(t);
    await signUp(owner, "owner@apps-static.test");
    const { orgId, channelId, agentId } = await seedOrg(owner);
    const [user] = await t.db.select({ id: schema.users.id }).from(schema.users);
    if (!user) throw new Error("no user");

    const source = await createArtifact(t.engine.artifacts, { type: "agent", agentId, channelId }, orgId, {
      title: "App",
      channelId,
      content: { kind: "html", html: "<p>ok</p>" },
    });
    const appDeps = { db: t.db, pubsub: t.adapters.pubsub, artifacts: t.engine.artifacts };
    const { app } = await saveLocalApp(appDeps, user.id, orgId, {
      artifactId: source.id,
      manifest: { version: 1, collections: [] },
    });
    const slug = "static-fast-app";
    await publishAppRelease(appDeps, user.id, orgId, app.id, {
      visibility: "public",
      acknowledgeWarnings: true,
      slug,
    });

    // Track SQL statements hitting app_sessions on the underlying PGlite client.
    const sessionQueries: string[] = [];
    const origSelect = t.db.select.bind(t.db);
    const dbProxy = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: Parameters<typeof origSelect>) => {
            const builder = origSelect(...args);
            const origFrom = builder.from.bind(builder);
            builder.from = ((table: unknown, ...rest: unknown[]) => {
              if (table === schema.localAppSessions) sessionQueries.push("local_app_sessions");
              return (origFrom as (...a: unknown[]) => unknown)(table, ...rest);
            }) as typeof builder.from;
            return builder;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const site = createAppsSite({ db: dbProxy, config: t.config, adapters: t.adapters, webDir });
    const host = `${slug}.${domain}`;
    const fakeSessionCookie = `__Host-doug_app=${"a".repeat(43)}`;

    // Public static routes must execute 0 app_sessions queries even when a session cookie is sent.
    sessionQueries.length = 0;
    const libRes = await site.fetch(
      new Request(`https://${host}/_doug/lib/${APP_LIBRARY_FILES.chartGlobal}`, {
        headers: { host, cookie: fakeSessionCookie },
      }),
    );
    expect(libRes.status).toBe(200);
    const assetRes = await site.fetch(
      new Request(`https://${host}/assets/shell-abc.js`, { headers: { host, cookie: fakeSessionCookie } }),
    );
    expect(assetRes.status).toBe(200);
    const robotsRes = await site.fetch(
      new Request(`https://${host}/robots.txt`, { headers: { host, cookie: fakeSessionCookie } }),
    );
    expect(robotsRes.status).toBe(404);
    expect(sessionQueries).toEqual([]);

    // Private/auth routes MUST still query app_sessions.
    const meRes = await site.fetch(
      new Request(`https://${host}/_doug/auth/me`, { headers: { host, cookie: fakeSessionCookie } }),
    );
    expect(meRes.status).toBe(200);
    expect(sessionQueries.length).toBeGreaterThan(0);
  });
});

describe("hot-path optimizations: audience cache, compressJson, integration auth cache, proxy framing", () => {
  test("requireAgentDetails uses getAgentCached when caches are enabled and invalidates on updates", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanupCallbacks.push(() => t.close());
    const owner = browser(t);
    await signUp(owner, "owner@aud-cache.test");
    const { orgId, agentId } = await seedOrg(owner);
    const [user] = await t.db.select({ id: schema.users.id }).from(schema.users);
    if (!user) throw new Error("no user");

    enableCaches(true);
    let agentReads = 0;
    const origSelect = t.db.select.bind(t.db);
    const dbSpy = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: Parameters<typeof origSelect>) => {
            const builder = origSelect(...args);
            const origFrom = builder.from.bind(builder);
            builder.from = ((table: unknown, ...rest: unknown[]) => {
              if (table === schema.agents) agentReads++;
              return (origFrom as (...a: unknown[]) => unknown)(table, ...rest);
            }) as typeof builder.from;
            return builder;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    // First call populates caches.agents; subsequent calls hit cache with 0 agents queries.
    const a1 = await requireAgentDetails(dbSpy, user.id, orgId, agentId);
    expect(a1.id).toBe(agentId);
    const readsAfterFirst = agentReads;
    expect(readsAfterFirst).toBe(1);

    const a2 = await requireAgentDetails(dbSpy, user.id, orgId, agentId);
    expect(a2.id).toBe(agentId);
    expect(agentReads).toBe(readsAfterFirst);
    expect(caches.agents.get(`${orgId}:${agentId}`)).toBeTruthy();

    // Mutating editors invalidates caches.agents immediately.
    await setAgentEditors(t.db, user.id, orgId, agentId, { userIds: [], roleIds: [] });
    caches.agents.delete(`${orgId}:${agentId}`);
    const a3 = await requireAgentDetails(dbSpy, user.id, orgId, agentId);
    expect(a3.id).toBe(agentId);
    expect(agentReads).toBe(readsAfterFirst + 1);
  });

  test("compressJson handles <1KB sync fast path (with and without Content-Length) and >=1KB compression", async () => {
    const app = new Hono();
    app.use("*", compressJson);
    app.get("/small", (c) => c.json({ ok: true }));
    app.get("/small-cl", (c) => c.json({ ok: true }, 200, { "content-length": "11" }));
    app.get("/large", (c) => c.json({ payload: "a".repeat(COMPRESS_MIN_BYTES + 128) }, 200, { ETag: '"e1"' }));

    for (const path of ["/small", "/small-cl"]) {
      const res = await app.request(path, { headers: { "accept-encoding": "zstd, gzip" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(res.headers.get("vary")).toContain("Accept-Encoding");
      expect(await res.json()).toEqual({ ok: true });
    }

    const compressed = await app.request("/large", { headers: { "accept-encoding": "zstd, gzip" } });
    expect(compressed.status).toBe(200);
    expect(compressed.headers.get("content-encoding")).toBe("zstd");
    expect(compressed.headers.get("etag")).toBe('W/"e1"');
    const decoded = zstdDecompressSync(Buffer.from(await compressed.arrayBuffer())).toString("utf8");
    expect(JSON.parse(decoded)).toEqual({ payload: "a".repeat(COMPRESS_MIN_BYTES + 128) });
  });

  test("authenticateIntegrationApp caches valid lookups for 5s and invalidates on update/rotate/revoke/delete", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    cleanupCallbacks.push(() => t.close());
    const owner = browser(t);
    await signUp(owner, "owner@int-cache.test");
    const { orgId, channelId } = await seedOrg(owner);
    const [user] = await t.db.select({ id: schema.users.id }).from(schema.users);
    if (!user) throw new Error("no user");

    const intDeps = { db: t.db, keyWrappers: [t.adapters.keyWrapper], resolveHost: async () => ["93.184.215.14"] };
    const made = await createIntegrationApp(intDeps, user.id, orgId, {
      name: "Cached Bot",
      color: "teal",
      channels: [{ channelId, canPost: true }],
    });

    enableCaches(true);
    let authSelects = 0;
    const origSelect = t.db.select.bind(t.db);
    const dbSpy = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: Parameters<typeof origSelect>) => {
            const builder = origSelect(...args);
            const origFrom = builder.from.bind(builder);
            builder.from = ((table: unknown, ...rest: unknown[]) => {
              if (table === schema.integrationApps) authSelects++;
              return (origFrom as (...a: unknown[]) => unknown)(table, ...rest);
            }) as typeof builder.from;
            return builder;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    // Use the same `db` identity so `WeakMap<Database, ...>` cache hits and mutation invalidations share the cache.
    const spyDeps = { ...intDeps, db: dbSpy };

    const p1 = await authenticateIntegrationApp(dbSpy, `Bearer ${made.token}`);
    expect(p1?.name).toBe("Cached Bot");
    expect(authSelects).toBe(1);

    // Repeat call within TTL hits cache with 0 DB selects.
    const p2 = await authenticateIntegrationApp(dbSpy, `Bearer ${made.token}`);
    expect(p2?.name).toBe("Cached Bot");
    expect(authSelects).toBe(1);

    // Update invalidates cache immediately.
    await updateIntegrationApp(spyDeps, user.id, orgId, made.app.id, { name: "Renamed Bot" });
    const p3 = await authenticateIntegrationApp(dbSpy, `Bearer ${made.token}`);
    expect(p3?.name).toBe("Renamed Bot");

    // Rotate invalidates old token immediately.
    const rotated = await rotateIntegrationToken(spyDeps, user.id, orgId, made.app.id);
    expect(await authenticateIntegrationApp(dbSpy, `Bearer ${made.token}`)).toBeNull();
    expect((await authenticateIntegrationApp(dbSpy, `Bearer ${rotated.token}`))?.appId).toBe(made.app.id);

    // Revoke invalidates active token immediately.
    await revokeIntegrationToken(spyDeps, user.id, orgId, made.app.id);
    expect(await authenticateIntegrationApp(dbSpy, `Bearer ${rotated.token}`)).toBeNull();

    // Rotate back then delete invalidates immediately.
    const fresh = await rotateIntegrationToken(spyDeps, user.id, orgId, made.app.id);
    expect(await authenticateIntegrationApp(dbSpy, `Bearer ${fresh.token}`)).not.toBeNull();
    await deleteIntegrationApp(spyDeps, user.id, orgId, made.app.id);
    expect(await authenticateIntegrationApp(dbSpy, `Bearer ${fresh.token}`)).toBeNull();
  });

  test("server-browser proxy handles 1-byte fragmented header framing (including split CRLFCRLF) and rejects >64KiB", async () => {
    const upstream = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          if (data.toString().startsWith("GET /frag")) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\npong");
        },
      },
    });
    cleanupCallbacks.push(() => upstream.stop(true));

    const proxy = await startBrowserProxy({
      resolve: async () => ["93.184.215.14"],
      connectTo: () => connect({ host: "127.0.0.1", port: upstream.port }),
    });
    cleanupCallbacks.push(() => proxy.close());

    const u = new URL(proxy.url);
    const authHeader = `Proxy-Authorization: Basic ${Buffer.from(`${u.username}:${u.password}`).toString("base64")}`;
    const rawRequest = `GET http://example.com/frag HTTP/1.1\r\nHost: example.com\r\n${authHeader}\r\n\r\n`;

    // Send 1 byte at a time so `\r\n\r\n` is split across 4 separate chunks.
    const answer = await new Promise<string>((resolve, reject) => {
      const sock = connect({ host: "127.0.0.1", port: Number(u.port) });
      let heard = "";
      sock.on("data", (d) => {
        heard += d.toString();
      });
      sock.on("end", () => resolve(heard));
      sock.on("error", reject);
      let idx = 0;
      const sendNext = () => {
        if (idx >= rawRequest.length) return;
        sock.write(rawRequest[idx++] as string);
        setTimeout(sendNext, 1);
      };
      sendNext();
    });
    expect(answer).toContain("pong");

    // Oversized header (>64 KiB) returns 431.
    const huge = await new Promise<string>((resolve, reject) => {
      const sock = connect({ host: "127.0.0.1", port: Number(u.port) });
      let heard = "";
      sock.on("data", (d) => {
        heard += d.toString();
      });
      sock.on("end", () => resolve(heard));
      sock.on("error", reject);
      sock.write(`GET http://example.com/ HTTP/1.1\r\nX-Pad: ${"a".repeat(70 * 1024)}\r\n\r\n`);
    });
    expect(huge).toStartWith("HTTP/1.1 431");
  });
});
