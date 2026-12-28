import { promisify } from "node:util";
import { constants, gzip, zstdCompress } from "node:zlib";
import { createMiddleware } from "hono/factory";
import { pickEncoding } from "./static-assets";

/**
 * Below this a JSON answer goes as it is: compression headers and CPU cost more than the bytes they save.
 */
export const COMPRESS_MIN_BYTES = 1024;
/** Up to this, compressed synchronously (well under a millisecond); above it, async/streamed so a large list never holds the loop. */
export const COMPRESS_SYNC_MAX_BYTES = 256 * 1024;
/** zlib's level 3: fast real-time JSON compression at a fraction of higher levels' CPU cost. */
export const GZIP_LEVEL = 3;
/** Zstandard level 1: ~3x faster than level 3 on JSON with nearly identical ratio. */
export const ZSTD_LEVEL = 1;

const zstdAsync = promisify(zstdCompress);
const gzipAsync = promisify(gzip);
const JSON_ENCODINGS = ["zstd", "gzip"] as const;

function toOwnedBytes(buf: Buffer): Uint8Array<ArrayBuffer> {
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength && buf.buffer instanceof ArrayBuffer) {
    return new Uint8Array(buf.buffer, 0, buf.byteLength);
  }
  return new Uint8Array(buf);
}

/** Compresses `bytes` off-thread with zstd at `ZSTD_LEVEL`. */
export async function compressZstdAsync(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const compressed = await zstdAsync(bytes, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
  return toOwnedBytes(compressed);
}

/** Compresses `bytes` off-thread with gzip at `GZIP_LEVEL`. */
export async function compressGzipAsync(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const compressed = await gzipAsync(bytes, { level: GZIP_LEVEL });
  return toOwnedBytes(compressed);
}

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
export const compressJson = createMiddleware(async (c, next) => {
  await next();
  const res = c.res;
  if (c.req.method === "HEAD" || res.status === 101 || res.status === 204 || res.status === 206 || res.status === 304)
    return;
  if (!res.body || res.headers.has("content-encoding") || res.headers.has("transfer-encoding")) return;
  const type = res.headers.get("content-type") ?? "";
  if (!/^application\/(?:[\w.+-]+\+)?json\b/i.test(type)) return;
  const cacheControl = res.headers.get("cache-control");
  if (cacheControl && NO_TRANSFORM.test(cacheControl)) return;
  // The answer depends on the request's header from here on, compressed or not: a cache in front keeps both.
  const vary = res.headers.get("vary");
  const varies = vary === "*" || (vary !== null && VARY_ACCEPT_ENCODING.test(vary));
  const withVary = varies ? null : vary ? `${vary}, Accept-Encoding` : "Accept-Encoding";
  const encoding = pickEncoding(c.req.header("accept-encoding"), JSON_ENCODINGS);
  if (!encoding) {
    if (withVary) c.res.headers.set("vary", withVary);
    return;
  }
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared < COMPRESS_MIN_BYTES) {
    if (withVary) c.res.headers.set("vary", withVary);
    return;
  }
  // A JSON answer is already whole in memory (`c.json`): read, it tells its size without guessing.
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
  let body: Uint8Array | ReadableStream<Uint8Array>;
  if (encoding === "zstd") {
    if (bytes.byteLength <= COMPRESS_SYNC_MAX_BYTES) {
      body = Bun.zstdCompressSync(bytes, { level: ZSTD_LEVEL });
    } else {
      body = await compressZstdAsync(bytes);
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
