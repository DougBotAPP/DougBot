import { promisify } from "node:util";
import { constants, zstdCompress } from "node:zlib";
import { createMiddleware } from "hono/factory";
import { pickEncoding } from "./static-assets";

/**
 * Below this a JSON answer goes as it is: compression headers and CPU cost more than the bytes they save.
 */
export const COMPRESS_MIN_BYTES = 1024;
/** Up to this, compressed synchronously (well under a millisecond); above it, async/streamed so a large list never holds the loop. */
const COMPRESS_SYNC_MAX_BYTES = 256 * 1024;
/** zlib's level 3: fast real-time JSON compression at a fraction of higher levels' CPU cost. */
const GZIP_LEVEL = 3;
/** Zstandard level 1: ~3x faster than level 3 on JSON with nearly identical ratio. */
const ZSTD_LEVEL = 1;

const zstdAsync = promisify(zstdCompress);
const JSON_ENCODINGS = ["zstd", "gzip"] as const;

const NO_TRANSFORM = /(?:^|,)\s*no-transform\s*(?:,|$)/i;
const VARY_ACCEPT_ENCODING = /(?:^|,)\s*accept-encoding\s*(?:,|$)/i;
const FAST_ZSTD = /(?:^|,)\s*zstd\s*(?:,|$)/;
const FAST_GZIP = /(?:^|,)\s*(?:x-)?gzip\s*(?:,|$)/;
const FAST_STAR = /(?:^|,)\s*\*\s*(?:,|$)/;

/** Fast path for common `Accept-Encoding` headers without quality weights (`;q=`), avoiding Map/split allocations. */
function pickJsonEncoding(header: string | undefined): (typeof JSON_ENCODINGS)[number] | null {
  if (!header) return null;
  if (!header.includes(";")) {
    const lower = header.toLowerCase();
    if (FAST_ZSTD.test(lower)) return "zstd";
    if (FAST_GZIP.test(lower)) return "gzip";
    if (FAST_STAR.test(lower)) return "zstd";
    return null;
  }
  return pickEncoding(header, JSON_ENCODINGS);
}

/**
 * The app's JSON answers compressed (`zstd` preferred, then `gzip`) for a client that takes them (every modern
 * browser, the phone's networking, Bun's fetch). The lists the apps read on start and on every return (messages with
 * their cards, channels, agents) are text that shrinks to a fifth, and a server with nothing in front of it sent them
 * whole: static files were already compressed at build time, the API never was. Only JSON: streams (server-sent events,
 * downloads, a socket's upgrade) and what is already encoded pass as they are, and so does an answer marked
 * `no-transform` (ADR 0268).
 */
export const compressJson = createMiddleware(async (c, next) => {
  const isHead = c.req.method === "HEAD";
  const encoding = isHead ? null : pickJsonEncoding(c.req.header("accept-encoding"));
  let trackedRes: Response | undefined;
  let trackedText: string | undefined;
  let trackedByteLen = -1;
  const origJson = c.json;
  if (encoding) {
    // Track `c.json` output directly so small (< 1 KiB) responses skip `res.arrayBuffer()` + re-wrapping, and larger
    // untouched `c.json` responses compress directly from the already-serialized string without reading the Response body.
    c.json = ((object: unknown, arg?: unknown, headers?: Record<string, string | string[]>) => {
      const text = JSON.stringify(object);
      const res = c.body(text as never, arg as never, { "Content-Type": "application/json", ...headers } as never);
      if (typeof text === "string") {
        trackedRes = res;
        trackedText = text;
        // Every UTF-16 code unit encodes to at most 3 UTF-8 bytes, so `length * 3 < 1024` guarantees `< 1024` bytes.
        trackedByteLen = text.length * 3 < COMPRESS_MIN_BYTES ? text.length : Buffer.byteLength(text);
      }
      return res;
    }) as unknown as typeof c.json;
  }
  try {
    await next();
  } finally {
    if (encoding) c.json = origJson;
  }
  const res = c.res;
  if (isHead || res.status === 101 || res.status === 204 || res.status === 206 || res.status === 304) return;
  if (!res.body || res.headers.has("content-encoding") || res.headers.has("transfer-encoding")) return;
  const type = res.headers.get("content-type") ?? "";
  if (!/^application\/(?:[\w.+-]+\+)?json\b/i.test(type)) return;
  const cacheControl = res.headers.get("cache-control");
  if (cacheControl && NO_TRANSFORM.test(cacheControl)) return;
  // The answer depends on the request's header from here on, compressed or not: a cache in front keeps both.
  const vary = res.headers.get("vary");
  const varies = vary === "*" || (vary !== null && VARY_ACCEPT_ENCODING.test(vary));
  const withVary = varies ? null : vary ? `${vary}, Accept-Encoding` : "Accept-Encoding";
  if (!encoding) {
    if (withVary) c.res.headers.set("vary", withVary);
    return;
  }
  if (res === trackedRes && trackedByteLen >= 0 && trackedByteLen < COMPRESS_MIN_BYTES) {
    if (withVary) res.headers.set("vary", withVary);
    return;
  }
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared < COMPRESS_MIN_BYTES) {
    if (withVary) c.res.headers.set("vary", withVary);
    return;
  }
  // A JSON answer is already whole in memory (`c.json`): reuse tracked UTF-8 bytes when untouched, else read body.
  const bytes =
    res === trackedRes && trackedText !== undefined && !res.bodyUsed
      ? Buffer.from(trackedText, "utf8")
      : new Uint8Array(await res.arrayBuffer());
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
  let body: Uint8Array | ReadableStream<Uint8Array>;
  if (encoding === "zstd") {
    if (bytes.byteLength <= COMPRESS_SYNC_MAX_BYTES) {
      body = Bun.zstdCompressSync(bytes, { level: ZSTD_LEVEL });
    } else {
      const compressed = await zstdAsync(bytes, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
      body = new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
    }
    headers.set("content-length", String(body.byteLength));
  } else if (bytes.byteLength <= COMPRESS_SYNC_MAX_BYTES) {
    body = Bun.gzipSync(bytes, { level: GZIP_LEVEL });
    headers.set("content-length", String(body.byteLength));
  } else {
    body = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
    headers.delete("content-length");
  }
  // Unset first: Hono's setter would copy the old answer's headers (its length among them) over these.
  c.res = undefined;
  c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
});
