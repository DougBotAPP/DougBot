import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib";
import { testConfig } from "@dougbot/config";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { COMPRESS_MIN_BYTES, compressJson } from "../src/http/compress";
import { createLocalizedPage } from "../src/http/page-lang";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";

function appWithCompression() {
  const app = new Hono();
  app.use("*", compressJson);
  app.get("/small", (c) => c.json({ ok: true }));
  app.get("/medium", (c) => c.json({ items: "x".repeat(COMPRESS_MIN_BYTES + 200) }, 200, { ETag: '"m1"' }));
  app.get("/huge", (c) => c.json({ items: "y".repeat(300 * 1024) }));
  app.get("/text", (c) => c.text("x".repeat(COMPRESS_MIN_BYTES + 200)));
  app.get("/no-transform", (c) =>
    c.json({ items: "z".repeat(COMPRESS_MIN_BYTES + 200) }, 200, { "Cache-Control": "no-transform" }),
  );
  return app;
}

test("compressJson gzips JSON >= 1 KiB, weakens strong ETag, streams large JSON, and leaves exceptions untouched", async () => {
  const app = appWithCompression();

  const small = await app.request("/small", { headers: { "accept-encoding": "gzip" } });
  expect(small.headers.get("content-encoding")).toBeNull();
  expect(await small.json()).toEqual({ ok: true });

  const noAccept = await app.request("/medium");
  expect(noAccept.headers.get("content-encoding")).toBeNull();
  expect(noAccept.headers.get("vary")).toContain("Accept-Encoding");

  const medium = await app.request("/medium", { headers: { "accept-encoding": "gzip, br" } });
  expect(medium.headers.get("content-encoding")).toBe("gzip");
  expect(medium.headers.get("etag")).toBe('W/"m1"');
  expect(medium.headers.get("vary")).toContain("Accept-Encoding");
  const unzipped = gunzipSync(Buffer.from(await medium.arrayBuffer())).toString("utf8");
  expect(JSON.parse(unzipped)).toEqual({ items: "x".repeat(COMPRESS_MIN_BYTES + 200) });

  const huge = await app.request("/huge", { headers: { "accept-encoding": "gzip" } });
  expect(huge.headers.get("content-encoding")).toBe("gzip");
  const unzippedHuge = gunzipSync(Buffer.from(await huge.arrayBuffer())).toString("utf8");
  expect(JSON.parse(unzippedHuge)).toEqual({ items: "y".repeat(300 * 1024) });

  const head = await app.request("/medium", { method: "HEAD", headers: { "accept-encoding": "gzip" } });
  expect(head.headers.get("content-encoding")).toBeNull();

  const plain = await app.request("/text", { headers: { "accept-encoding": "gzip" } });
  expect(plain.headers.get("content-encoding")).toBeNull();

  const noTransform = await app.request("/no-transform", { headers: { "accept-encoding": "gzip" } });
  expect(noTransform.headers.get("content-encoding")).toBeNull();
});

test("compressJson prefers zstd when accepted and respects q=0 fallback to gzip", async () => {
  const app = appWithCompression();

  const mediumZstd = await app.request("/medium", {
    headers: { "accept-encoding": "gzip, deflate, br, zstd" },
  });
  expect(mediumZstd.headers.get("content-encoding")).toBe("zstd");
  expect(mediumZstd.headers.get("etag")).toBe('W/"m1"');
  expect(mediumZstd.headers.get("vary")).toContain("Accept-Encoding");
  const decodedMedium = zstdDecompressSync(Buffer.from(await mediumZstd.arrayBuffer())).toString("utf8");
  expect(JSON.parse(decodedMedium)).toEqual({ items: "x".repeat(COMPRESS_MIN_BYTES + 200) });

  const hugeZstd = await app.request("/huge", {
    headers: { "accept-encoding": "zstd, gzip" },
  });
  expect(hugeZstd.headers.get("content-encoding")).toBe("zstd");
  const decodedHuge = zstdDecompressSync(Buffer.from(await hugeZstd.arrayBuffer())).toString("utf8");
  expect(JSON.parse(decodedHuge)).toEqual({ items: "y".repeat(300 * 1024) });

  const zstdForbidden = await app.request("/medium", {
    headers: { "accept-encoding": "zstd;q=0, gzip" },
  });
  expect(zstdForbidden.headers.get("content-encoding")).toBe("gzip");
  expect(JSON.parse(gunzipSync(Buffer.from(await zstdForbidden.arrayBuffer())).toString("utf8"))).toEqual({
    items: "x".repeat(COMPRESS_MIN_BYTES + 200),
  });

  const noneAccepted = await app.request("/medium", {
    headers: { "accept-encoding": "zstd;q=0, gzip;q=0, *;q=0" },
  });
  expect(noneAccepted.headers.get("content-encoding")).toBeNull();
  expect(noneAccepted.headers.get("vary")).toContain("Accept-Encoding");
});

test("createLocalizedPage negotiates br -> zstd -> gzip -> plain and respects q weights", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dougbot-page-lang-zstd-"));
  try {
    const html = `<!doctype html><html lang="en"><body>${"hello ".repeat(300)}</body></html>`;
    const file = join(dir, "index.html");
    writeFileSync(file, html);
    const page = createLocalizedPage(file);
    const app = new Hono();
    app.get("*", async (c) => (await page(c)) ?? c.text("fallback"));

    const brEqual = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "accept-encoding": "gzip, deflate, br, zstd" },
    });
    expect(brEqual.headers.get("content-encoding")).toBe("br");
    expect(brotliDecompressSync(Buffer.from(await brEqual.arrayBuffer())).toString("utf8")).toContain(
      '<html lang="pt-BR">',
    );

    const zstdPreferred = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "accept-encoding": "zstd;q=1, br;q=0.5, gzip" },
    });
    expect(zstdPreferred.headers.get("content-encoding")).toBe("zstd");
    expect(zstdDecompressSync(Buffer.from(await zstdPreferred.arrayBuffer())).toString("utf8")).toContain(
      '<html lang="pt-BR">',
    );

    const zstdNoBr = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "accept-encoding": "gzip, zstd" },
    });
    expect(zstdNoBr.headers.get("content-encoding")).toBe("zstd");
    expect(zstdDecompressSync(Buffer.from(await zstdNoBr.arrayBuffer())).toString("utf8")).toContain(
      '<html lang="pt-BR">',
    );

    const gzFallback = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "accept-encoding": "br;q=0, zstd;q=0, gzip" },
    });
    expect(gzFallback.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await gzFallback.arrayBuffer())).toString("utf8")).toContain('<html lang="pt-BR">');

    const plainFallback = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "accept-encoding": "*;q=0" },
    });
    expect(plainFallback.headers.get("content-encoding")).toBeNull();
    expect(await plainFallback.text()).toContain('<html lang="pt-BR">');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compressJson compresses text/csv/html/script/yaml/xml, sets Content-Length on >256KB gzip/zstd, and skips SSE/binary", async () => {
  const app = new Hono();
  app.use("*", compressJson);
  const payload = "row,value,description\n".repeat(120);
  const bigJson = JSON.stringify({ rows: "a".repeat(300 * 1024) });
  for (const [path, type] of [
    ["/csv", "text/csv; charset=utf-8"],
    ["/plain", "text/plain; charset=utf-8"],
    ["/html", "text/html; charset=utf-8"],
    ["/js", "text/javascript; charset=utf-8"],
    ["/css", "text/css; charset=utf-8"],
    ["/sh", "text/x-shellscript; charset=utf-8"],
    ["/appjs", "application/javascript"],
    ["/yaml", "application/yaml; charset=utf-8"],
    ["/xml", "application/xml; charset=utf-8"],
  ] as const) {
    app.get(path, (c) => c.body(payload, 200, { "content-type": type }));
  }
  app.get("/big", (c) => c.body(bigJson, 200, { "content-type": "application/json" }));
  app.get("/sse", (c) => c.body(`data: ${"x".repeat(2048)}\n\n`, 200, { "content-type": "text/event-stream" }));
  app.get("/bin", (c) => c.body(new Uint8Array(2048), 200, { "content-type": "application/octet-stream" }));
  app.get("/png", (c) => c.body(new Uint8Array(2048), 200, { "content-type": "image/png" }));

  for (const path of ["/csv", "/plain", "/html", "/js", "/css", "/sh", "/appjs", "/yaml", "/xml"]) {
    const zst = await app.request(path, { headers: { "accept-encoding": "zstd, gzip" } });
    expect(zst.headers.get("content-encoding")).toBe("zstd");
    const zbytes = Buffer.from(await zst.arrayBuffer());
    expect(Number(zst.headers.get("content-length"))).toBe(zbytes.byteLength);
    expect(zstdDecompressSync(zbytes).toString("utf8")).toBe(payload);
  }

  for (const [enc, decode] of [
    ["gzip", (b: Buffer) => gunzipSync(b).toString("utf8")],
    ["zstd", (b: Buffer) => zstdDecompressSync(b).toString("utf8")],
  ] as const) {
    const res = await app.request("/big", { headers: { "accept-encoding": enc } });
    expect(res.headers.get("content-encoding")).toBe(enc);
    const buf = Buffer.from(await res.arrayBuffer());
    expect(Number(res.headers.get("content-length"))).toBe(buf.byteLength);
    expect(decode(buf)).toBe(bigJson);
  }

  for (const path of ["/sse", "/bin", "/png"]) {
    const res = await app.request(path, { headers: { "accept-encoding": "zstd, gzip" } });
    expect(res.headers.get("content-encoding")).toBeNull();
  }
});

test("createApp and createOperatorApp compress OpenAPI JSON and install scripts", async () => {
  const app = createApp({ edition: "selfhost", version: "1", modules: [], pingDatabase: async () => {} });
  for (const path of ["/api/openapi.json", "/install", "/install/docker-compose.yml"]) {
    const res = await app.request(path, { headers: { "accept-encoding": "zstd, gzip" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("zstd");
    const raw = Buffer.from(await res.arrayBuffer());
    expect(Number(res.headers.get("content-length"))).toBe(raw.byteLength);
    expect(zstdDecompressSync(raw).byteLength).toBeGreaterThan(raw.byteLength);
  }

  const token = "operator-compress-test-token-1234567890";
  const op = createOperatorApp(
    { db: {} as never, config: testConfig(), version: "test", log: createLogger("error") },
    token,
  );
  const opDoc = await op.request("/api/operator/v1/openapi.json", {
    headers: { authorization: `Bearer ${token}`, "accept-encoding": "zstd, gzip" },
  });
  expect(opDoc.status).toBe(200);
  expect(opDoc.headers.get("content-encoding")).toBe("zstd");
  const opRaw = Buffer.from(await opDoc.arrayBuffer());
  expect(JSON.parse(zstdDecompressSync(opRaw).toString("utf8")).openapi).toBe("3.1.0");
});

test("createLocalizedPage emits weak ETag, returns 304 on If-None-Match, and honors stat TTL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dougbot-page-lang-etag-"));
  try {
    const file = join(dir, "index.html");
    const v1 = `<!doctype html><html lang="en"><body>${"hello ".repeat(300)}v1</body></html>`;
    writeFileSync(file, v1);
    let clock = 10_000;
    const page = createLocalizedPage(file, { statTtlMs: 5_000, now: () => clock });
    const app = new Hono();
    app.get("*", async (c) => (await page(c)) ?? c.text("en"));

    const first = await app.request("/docs", { headers: { "accept-language": "pt-BR", "accept-encoding": "zstd" } });
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/".+-pt-BR"$/);
    expect(zstdDecompressSync(Buffer.from(await first.arrayBuffer())).toString("utf8")).toContain("v1");

    const notMod = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "accept-encoding": "zstd", "if-none-match": etag ?? "" },
    });
    expect(notMod.status).toBe(304);
    expect(notMod.headers.get("etag")).toBe(etag);
    expect((await notMod.arrayBuffer()).byteLength).toBe(0);

    // Within 5s TTL, a file change is not re-statted yet; after 5s, it reloads and emits a new ETag.
    writeFileSync(file, `${v1}<!-- v2 -->`);
    clock += 2_000;
    const withinTtl = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "if-none-match": etag ?? "" },
    });
    expect(withinTtl.status).toBe(304);

    clock += 4_000;
    const refreshed = await app.request("/docs", {
      headers: { "accept-language": "pt-BR", "if-none-match": etag ?? "" },
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get("etag")).not.toBe(etag);
    expect(await refreshed.text()).toContain("<!-- v2 -->");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
