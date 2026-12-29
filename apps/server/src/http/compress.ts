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

/**
 * The app's JSON answers compressed (`zstd` preferred, then `gzip`) for a client that takes them (every modern
 * browser, the phone's networking, Bun's fetch). The lists the apps read on start and on every return (messages with
 * their cards, channels, agents) are text that shrinks to a fifth, and a server with nothing in front of it sent them
 * whole: static files were already compressed at build time, the API never was. Only JSON: streams (server-sent events,
 * downloads, a socket's upgrade) and what is already encoded pass as they are, and so does an answer marked
 * `no-transform` (ADR 0268).
 */
function mutableHeaders(headers: Headers): Headers {
  try {
    // Fast check: Hono's `c.json()` always creates mutable headers, avoiding a `new Headers()` clone.
    headers.set("x-doug-m", "1");
    headers.delete("x-doug-m");
    return headers;
  } catch {
    return new Headers(headers);
  }
}

function setVaryHeader(headers: Headers, value: string): Headers {
  try {
    headers.set("vary", value);
    return headers;
  } catch {
    const copy = new Headers(headers);
    copy.set("vary", value);
    return copy;
  }
}

export const compressJson = createMiddleware(async (c, next) => {
  await next();
  const res = c.res;
  const status = res.status;
  if (c.req.method === "HEAD" || status === 101 || status === 204 || status === 206 || status === 304) return;
  const resHeaders = res.headers;
  if (!res.body || resHeaders.has("content-encoding") || resHeaders.has("transfer-encoding")) return;
  const type = resHeaders.get("content-type");
  if (!type || (!type.startsWith("application/json") && !/^application\/(?:[\w.+-]+\+)?json\b/i.test(type))) return;
  const cacheControl = resHeaders.get("cache-control");
  if (cacheControl && NO_TRANSFORM.test(cacheControl)) return;
  // The answer depends on the request's header from here on, compressed or not: a cache in front keeps both.
  const vary = resHeaders.get("vary");
  const varies = vary === "*" || (vary !== null && VARY_ACCEPT_ENCODING.test(vary));
  const withVary = varies ? null : vary ? `${vary}, Accept-Encoding` : "Accept-Encoding";
  const accept = c.req.header("accept-encoding");
  const encoding = accept ? pickEncoding(accept, JSON_ENCODINGS) : null;
  if (!encoding) {
    if (withVary) setVaryHeader(resHeaders, withVary);
    return;
  }
  const rawLength = resHeaders.get("content-length");
  if (rawLength !== null) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared < COMPRESS_MIN_BYTES) {
      if (withVary) setVaryHeader(resHeaders, withVary);
      return;
    }
  }
  // A JSON answer is already whole in memory (`c.json`): `Bun.peek(res.bytes())` reads it synchronously with no await.
  const pending = res.bytes();
  const peeked = Bun.peek(pending);
  const bytes = (peeked instanceof Uint8Array ? peeked : await pending) as Uint8Array<ArrayBuffer>;
  const headers = withVary ? setVaryHeader(resHeaders, withVary) : resHeaders;
  if (bytes.byteLength < COMPRESS_MIN_BYTES) {
    c.res = undefined;
    c.res = new Response(bytes, { status, statusText: res.statusText, headers });
    return;
  }
  const outHeaders = headers === resHeaders ? mutableHeaders(resHeaders) : headers;
  outHeaders.set("content-encoding", encoding);
  const etag = outHeaders.get("etag");
  if (etag && !etag.startsWith("W/")) outHeaders.set("etag", `W/${etag}`);
  let body: Uint8Array | ReadableStream<Uint8Array>;
  if (encoding === "zstd") {
    if (bytes.byteLength <= COMPRESS_SYNC_MAX_BYTES) {
      body = Bun.zstdCompressSync(bytes, { level: ZSTD_LEVEL });
    } else {
      const compressed = await zstdAsync(bytes, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
      body = new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
    }
    outHeaders.set("content-length", String(body.byteLength));
  } else if (bytes.byteLength <= COMPRESS_SYNC_MAX_BYTES) {
    body = Bun.gzipSync(bytes, { level: GZIP_LEVEL });
    outHeaders.set("content-length", String(body.byteLength));
  } else {
    body = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("gzip"));
    outHeaders.delete("content-length");
  }
  // Unset first: Hono's setter would copy the old answer's headers (its length among them) over these.
  c.res = undefined;
  c.res = new Response(body as Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>, {
    status,
    statusText: res.statusText,
    headers: outHeaders,
  });
});
