import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync, zstdDecompressSync } from "node:zlib";
import { schema } from "@dougbot/db";
import { clearCaches, deleteAccount, enableCaches } from "@dougbot/engine";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { createPrecompressedStatic } from "../src/http/static-assets";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { browser, createTestServer, signUp, type TestServer } from "./harness";

const TOKEN = "openapi-static-cache-token-".padEnd(48, "x");
const BEARER = `Bearer ${TOKEN}`;

let srv: TestServer | undefined;
let tmpDir: string | undefined;

afterEach(async () => {
  enableCaches(false);
  clearCaches();
  if (srv) {
    await srv.close();
    srv = undefined;
  }
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
});

describe("cached pre-compressed OpenAPI & operator JSON compression", () => {
  test("app /api/openapi.json caches, pre-compresses zstd/gzip with byte-for-byte parity, and serves 304/HEAD", async () => {
    srv = await createTestServer();

    const rawRes = await srv.app.request("/api/openapi.json");
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-encoding")).toBeNull();
    expect(rawRes.headers.get("vary")).toContain("Accept-Encoding");
    const etag = rawRes.headers.get("etag");
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    const rawBuf = Buffer.from(await rawRes.arrayBuffer());
    const rawDoc = JSON.parse(rawBuf.toString("utf8")) as { openapi: string; paths: Record<string, unknown> };
    expect(rawDoc.openapi).toBe("3.1.0");
    expect(Object.keys(rawDoc.paths)).toContain("/app/me");

    // Pre-compressed zstd variant matches raw bytes identically and compresses dramatically.
    const zstdRes = await srv.app.request("/api/openapi.json", {
      headers: { "accept-encoding": "gzip, deflate, br, zstd" },
    });
    expect(zstdRes.status).toBe(200);
    expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
    expect(zstdRes.headers.get("etag")).toBe(etag);
    expect(zstdRes.headers.get("vary")).toContain("Accept-Encoding");
    const zstdBuf = Buffer.from(await zstdRes.arrayBuffer());
    expect(zstdBuf.byteLength).toBeLessThan(rawBuf.byteLength * 0.25);
    expect(zstdDecompressSync(zstdBuf)).toEqual(rawBuf);

    // Pre-compressed gzip variant matches raw bytes identically.
    const gzipRes = await srv.app.request("/api/openapi.json", {
      headers: { "accept-encoding": "zstd;q=0, gzip" },
    });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzipRes.headers.get("etag")).toBe(etag);
    const gzipBuf = Buffer.from(await gzipRes.arrayBuffer());
    expect(gzipBuf.byteLength).toBeLessThan(rawBuf.byteLength * 0.25);
    expect(gunzipSync(gzipBuf)).toEqual(rawBuf);

    // Conditional request with matching ETag returns 304 Not Modified with empty body.
    const notMod = await srv.app.request("/api/openapi.json", {
      headers: { "accept-encoding": "zstd, gzip", "if-none-match": etag ?? "" },
    });
    expect(notMod.status).toBe(304);
    expect(notMod.headers.get("etag")).toBe(etag);
    expect(notMod.headers.get("vary")).toContain("Accept-Encoding");
    expect(await notMod.text()).toBe("");

    // HEAD returns headers and content-length with empty body.
    const headRes = await srv.app.request("/api/openapi.json", {
      method: "HEAD",
      headers: { "accept-encoding": "zstd" },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-encoding")).toBe("zstd");
    expect(Number(headRes.headers.get("content-length"))).toBe(zstdBuf.byteLength);
    expect(await headRes.text()).toBe("");
  });

  test("operator API caches/pre-compresses /openapi.json and compresses /api/operator/v1/* JSON responses", async () => {
    srv = await createTestServer({ env: { OPERATOR_API_TOKEN: TOKEN } });
    const opApp = createOperatorApp(
      { db: srv.db, config: srv.config, version: "test", log: createLogger("error") },
      TOKEN,
    );

    // Auth guard still applies to /openapi.json.
    expect((await opApp.request("/api/operator/v1/openapi.json")).status).toBe(401);

    const rawRes = await opApp.request("/api/operator/v1/openapi.json", {
      headers: { authorization: BEARER },
    });
    expect(rawRes.status).toBe(200);
    const etag = rawRes.headers.get("etag");
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    const rawBuf = Buffer.from(await rawRes.arrayBuffer());

    const zstdRes = await opApp.request("/api/operator/v1/openapi.json", {
      headers: { authorization: BEARER, "accept-encoding": "zstd, gzip" },
    });
    expect(zstdRes.status).toBe(200);
    expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
    expect(zstdRes.headers.get("etag")).toBe(etag);
    const zstdBuf = Buffer.from(await zstdRes.arrayBuffer());
    expect(zstdBuf.byteLength).toBeLessThan(rawBuf.byteLength * 0.25);
    expect(zstdDecompressSync(zstdBuf)).toEqual(rawBuf);

    const notMod = await opApp.request("/api/operator/v1/openapi.json", {
      headers: { authorization: BEARER, "if-none-match": etag ?? "" },
    });
    expect(notMod.status).toBe(304);
    expect(await notMod.text()).toBe("");

    // Large operator JSON list compresses via compressJson middleware.
    await srv.db
      .insert(schema.organizations)
      .values(Array.from({ length: 30 }, (_, i) => ({ name: `Operator Compression Org ${i}` })));

    const orgsRaw = await opApp.request("/api/operator/v1/orgs?limit=50", {
      headers: { authorization: BEARER },
    });
    expect(orgsRaw.status).toBe(200);
    expect(orgsRaw.headers.get("content-encoding")).toBeNull();
    const orgsRawJson = await orgsRaw.json();

    const orgsZstd = await opApp.request("/api/operator/v1/orgs?limit=50", {
      headers: { authorization: BEARER, "accept-encoding": "zstd, gzip" },
    });
    expect(orgsZstd.status).toBe(200);
    expect(orgsZstd.headers.get("content-encoding")).toBe("zstd");
    expect(orgsZstd.headers.get("vary")).toContain("Accept-Encoding");
    const orgsZstdBuf = Buffer.from(await orgsZstd.arrayBuffer());
    expect(JSON.parse(zstdDecompressSync(orgsZstdBuf).toString("utf8"))).toEqual(orgsRawJson);

    const orgsGzip = await opApp.request("/api/operator/v1/orgs?limit=50", {
      headers: { authorization: BEARER, "accept-encoding": "zstd;q=0, gzip" },
    });
    expect(orgsGzip.status).toBe(200);
    expect(orgsGzip.headers.get("content-encoding")).toBe("gzip");
    expect(JSON.parse(gunzipSync(Buffer.from(await orgsGzip.arrayBuffer())).toString("utf8"))).toEqual(orgsRawJson);

    // Small responses (< 1 KiB) remain uncompressed.
    const healthRes = await opApp.request("/api/operator/v1/health", {
      headers: { authorization: BEARER, "accept-encoding": "zstd, gzip" },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("content-encoding")).toBeNull();
  });
});

describe("public landing serverHasAccounts cache & static-assets stat cache", () => {
  test("serverHasAccounts never caches false, serves repeat GET / with 0 SQL once an account exists, and invalidates on deleteAccount", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "doug-landing-cache-"));
    mkdirSync(join(tmpDir, ".landing"), { recursive: true });
    writeFileSync(join(tmpDir, "index.html"), '<html lang="en">workspace</html>');
    writeFileSync(join(tmpDir, ".landing", "en.html"), "welcome-en");
    writeFileSync(join(tmpDir, ".landing", "en.html.br"), brotliCompressSync("welcome-en"));

    srv = await createTestServer({ env: { ALLOW_SIGNUP: "true", LANDING_PAGE: "true" } });
    enableCaches(true);

    const app = createApp({
      edition: "selfhost",
      version: "test",
      modules: [],
      pingDatabase: async () => {},
      webDir: tmpDir,
      services: { db: srv.db, auth: srv.auth, adapters: srv.adapters, config: { ...srv.config, LANDING_PAGE: true } },
    });

    // Empty server: false is NOT cached so first signup switches immediately to landing.
    expect(await (await app.request("/")).text()).toContain("workspace");

    const visitor = browser(srv);
    await signUp(visitor, "first@example.org");
    expect(await (await app.request("/")).text()).toBe("welcome-en");

    // Instrument PGlite client to assert 0 SQL queries on repeated unauthenticated GET /.
    const client = (srv.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = client.query.bind(client);
    let sqlCount = 0;
    client.query = (...args: unknown[]) => {
      sqlCount++;
      return origQuery(...args);
    };
    try {
      for (let i = 0; i < 10; i++) {
        const res = await app.request("/", { headers: { "accept-encoding": "br" } });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-encoding")).toBe("br");
        expect(brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString("utf8")).toBe("welcome-en");
      }
      expect(sqlCount).toBe(0);
    } finally {
      client.query = origQuery;
    }

    // Deleting the sole account clears the cached true value immediately.
    const [onlyUser] = await srv.db.select({ id: schema.users.id }).from(schema.users);
    if (!onlyUser) throw new Error("expected user");
    await deleteAccount(srv.db, onlyUser.id);
    expect(await (await app.request("/")).text()).toContain("workspace");
  });

  test("static-assets caches fingerprinted assets immutably and mutable files for statTtlMs while bounding entries", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "doug-stat-cache-"));
    mkdirSync(join(tmpDir, "assets"), { recursive: true });

    const fingerprinted = join(tmpDir, "assets", "bundle-A9k3Z2xQ.js");
    const jsBody = `export const v = "${"fingerprinted-".repeat(120)}";`;
    writeFileSync(fingerprinted, jsBody);
    writeFileSync(`${fingerprinted}.br`, brotliCompressSync(jsBody));
    writeFileSync(`${fingerprinted}.gz`, gzipSync(jsBody));

    const htmlPath = join(tmpDir, "index.html");
    writeFileSync(htmlPath, "<html>v1</html>");
    writeFileSync(`${htmlPath}.gz`, gzipSync("<html>v1</html>"));

    const app = new Hono();
    app.use("/*", createPrecompressedStatic({ root: tmpDir, statTtlMs: 60_000, maxStatEntries: 2 }));
    app.all("*", (c) => c.text("Not found", 404));

    // Warm fingerprinted asset + sidecars, then remove files from disk to prove 0 stat/read syscalls on repeat hits.
    const r1 = await app.request("/assets/bundle-A9k3Z2xQ.js", { headers: { "accept-encoding": "br, gzip" } });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("content-encoding")).toBe("br");
    const etag1 = r1.headers.get("etag");
    expect(brotliDecompressSync(Buffer.from(await r1.arrayBuffer())).toString("utf8")).toBe(jsBody);

    unlinkSync(fingerprinted);
    unlinkSync(`${fingerprinted}.br`);
    unlinkSync(`${fingerprinted}.gz`);

    // Still serves from immutable stat + RAM cache with zero disk access.
    const r2 = await app.request("/assets/bundle-A9k3Z2xQ.js", { headers: { "accept-encoding": "br, gzip" } });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("etag")).toBe(etag1);
    expect(brotliDecompressSync(Buffer.from(await r2.arrayBuffer())).toString("utf8")).toBe(jsBody);

    // Non-fingerprinted file within statTtlMs also serves from stat+RAM cache without re-statting.
    const h1 = await app.request("/index.html", { headers: { "accept-encoding": "gzip" } });
    expect(gunzipSync(Buffer.from(await h1.arrayBuffer())).toString("utf8")).toBe("<html>v1</html>");
    writeFileSync(htmlPath, "<html>v2-longer-content</html>");
    writeFileSync(`${htmlPath}.gz`, gzipSync("<html>v2-longer-content</html>"));
    const h2 = await app.request("/index.html", { headers: { "accept-encoding": "gzip" } });
    expect(gunzipSync(Buffer.from(await h2.arrayBuffer())).toString("utf8")).toBe("<html>v1</html>");

    // Evicting index.html by filling maxStatEntries=2 forces a fresh stat on next hit.
    writeFileSync(join(tmpDir, "a.txt"), "aaa");
    writeFileSync(join(tmpDir, "b.txt"), "bbb");
    expect(await (await app.request("/a.txt")).text()).toBe("aaa");
    expect(await (await app.request("/b.txt")).text()).toBe("bbb");
    const h3 = await app.request("/index.html", { headers: { "accept-encoding": "gzip" } });
    expect(gunzipSync(Buffer.from(await h3.arrayBuffer())).toString("utf8")).toBe("<html>v2-longer-content</html>");
  });
});
