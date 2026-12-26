import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { createMiddleware } from "hono/factory";
import { pickEncoding } from "./static-assets";

/**
 * Below this an answer goes as it is: compression headers and CPU cost more than the bytes they save.
 */
export const COMPRESS_MIN_BYTES = 1024;
/** Up to this, compressed synchronously (well under a millisecond); above it, off-thread async so a large payload never holds the loop. */
const COMPRESS_SYNC_MAX_BYTES = 256 * 1024;
/** zlib's level 3: fast real-time compression at a fraction of higher levels' CPU cost. */
const GZIP_LEVEL = 3;
/** Zstandard level 1: ~3x faster than level 3 on JSON/text with nearly identical ratio. */
const ZSTD_LEVEL = 1;

const gzipAsync = promisify(gzip);
const RESPONSE_ENCODINGS = ["zstd", "gzip"] as const;

/** Compressible text/structured MIME types (explicitly excluding SSE `text/event-stream` and binary payloads). */
const COMPRESSIBLE_TYPE =
  /^(?:application\/(?:(?:[\w.+-]+\+)?json|javascript|yaml|xml)|text\/(?:csv|plain|html|javascript|css|x-shellscript))\b/i;
const NO_TRANSFORM = /(?:^|,)\s*no-transform\s*(?:,|$)/i;
const VARY_ACCEPT_ENCODING = /(?:^|,)\s*accept-encoding\s*(?:,|$)/i;

/**
 * Compresses JSON and text/script responses (`zstd` preferred, then `gzip`) for clients that accept them (browsers,
 * mobile networking, Bun's fetch). Streams (SSE `text/event-stream`, downloads, socket upgrades), partial responses
 * (`206`), already-encoded payloads, and answers marked `no-transform` pass through untouched (ADR 0268).
 */
export const compressJson = createMiddleware(async (c, next) => {
  await next();
  const res = c.res;
  if (c.req.method === "HEAD" || res.status === 101 || res.status === 204 || res.status === 206 || res.status === 304)
    return;
  if (!res.body || res.headers.has("content-encoding") || res.headers.has("transfer-encoding")) return;
  const type = res.headers.get("content-type") ?? "";
  if (!COMPRESSIBLE_TYPE.test(type)) return;
  const cacheControl = res.headers.get("cache-control");
  if (cacheControl && NO_TRANSFORM.test(cacheControl)) return;
  // The answer depends on the request's header from here on, compressed or not: a cache in front keeps both.
  const vary = res.headers.get("vary");
  const varies = vary === "*" || (vary !== null && VARY_ACCEPT_ENCODING.test(vary));
  const withVary = varies ? null : vary ? `${vary}, Accept-Encoding` : "Accept-Encoding";
  const encoding = pickEncoding(c.req.header("accept-encoding"), RESPONSE_ENCODINGS);
  if (!encoding) {
    if (withVary) c.res.headers.set("vary", withVary);
    return;
  }
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared < COMPRESS_MIN_BYTES) {
    if (withVary) c.res.headers.set("vary", withVary);
    return;
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const headers = new Headers(res.headers);
  if (withVary) headers.set("vary", withVary);
  if (bytes.byteLength < COMPRESS_MIN_BYTES) {
    c.res = undefined;
    c.res = new Response(bytes, { status: res.status, statusText: res.statusText, headers });
    return;
  }
  headers.set("content-encoding", encoding);
  const etag = headers.get("etag");
  if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
  let body: Uint8Array<ArrayBuffer>;
  if (encoding === "zstd") {
    if (bytes.byteLength <= COMPRESS_SYNC_MAX_BYTES) {
      body = Bun.zstdCompressSync(bytes, { level: ZSTD_LEVEL }) as Uint8Array<ArrayBuffer>;
    } else {
      const compressed = await Bun.zstdCompress(bytes, { level: ZSTD_LEVEL });
      body = new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength) as Uint8Array<ArrayBuffer>;
    }
  } else if (bytes.byteLength <= COMPRESS_SYNC_MAX_BYTES) {
    body = Bun.gzipSync(bytes, { level: GZIP_LEVEL });
  } else {
    const compressed = await gzipAsync(bytes, { level: GZIP_LEVEL });
    body = new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength) as Uint8Array<ArrayBuffer>;
  }
  headers.set("content-length", String(body.byteLength));
  // Unset first: Hono's setter would copy the old answer's headers (its length among them) over these.
  c.res = undefined;
  c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
});
