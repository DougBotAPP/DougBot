import { expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import { COMPRESS_MIN_BYTES, compressJson } from "../src/http/compress";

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
