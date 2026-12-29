import { promisify } from "node:util";
import { gzip } from "node:zlib";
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

const gzipAsync = promisify(gzip);
const JSON_ENCODINGS = ["zstd", "gzip"] as const;

const NO_TRANSFORM = /(?:^|,)\s*no-transform\s*(?:,|$)/i;
const VARY_ACCEPT_ENCODING = /(?:^|,)\s*accept-encoding\s*(?:,|$)/i;

export function pickJsonEncoding(header: string | null | undefined) {
  if (!header) return "identity";
  if (header.includes(";")) return pickEncoding(header, JSON_ENCODINGS) ?? "identity";
  if (/(?:^|,)\s*(?:zstd|\*)\s*(?:,|$)/i.test(header)) return "zstd";
  return /(?:^|,)\s*(?:x-)?gzip\s*(?:,|$)/i.test(header) ? "gzip" : "identity";
}

type Encoding = (typeof JSON_ENCODINGS)[number];

export function compressBytes(bytes: Uint8Array<ArrayBuffer>, encoding: Encoding) {
  if (bytes.length <= COMPRESS_SYNC_MAX_BYTES)
    return encoding === "gzip"
      ? Bun.gzipSync(bytes, { level: GZIP_LEVEL })
      : Bun.zstdCompressSync(bytes, { level: ZSTD_LEVEL });
  return encoding === "gzip" ? gzipAsync(bytes, { level: GZIP_LEVEL }) : Bun.zstdCompress(bytes, { level: ZSTD_LEVEL });
}

export function encodedHeaders(headers: Headers, encoding: Encoding) {
  headers.set("content-encoding", encoding);
  const etag = headers.get("etag");
  if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
}

export function transformableJson(res: Response) {
  return (
    !res.headers.has("content-encoding") &&
    !res.headers.has("transfer-encoding") &&
    /^application\/(?:[\w.+-]+\+)?json\b/i.test(res.headers.get("content-type") ?? "") &&
    !NO_TRANSFORM.test(res.headers.get("cache-control") ?? "") &&
    res.body !== null
  );
}

export function varyOnEncoding(headers: Headers) {
  const vary = headers.get("vary");
  if (vary !== "*" && !(vary && VARY_ACCEPT_ENCODING.test(vary)))
    headers.set("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
}

/** Compress whole JSON answers only (ADR 0268). Stream large gzip responses unless keeping their bytes for reuse. */
export const compressJson = createMiddleware(async (c, next) => {
  await next();
  const res = c.res;
  if (c.req.method === "HEAD" || res.status === 101 || res.status === 204 || res.status === 206 || res.status === 304)
    return;
  if (!transformableJson(res)) return;
  const headers = res.headers;
  varyOnEncoding(headers);
  const declared = headers.get("content-length");
  if (declared !== null && Number(declared) < COMPRESS_MIN_BYTES) return;
  const encoding = pickJsonEncoding(c.req.header("accept-encoding"));
  if (encoding === "identity") return;
  const bytes = new Uint8Array(await res.arrayBuffer());
  let body: Uint8Array | ReadableStream<Uint8Array> = bytes;
  if (bytes.length >= COMPRESS_MIN_BYTES) {
    encodedHeaders(headers, encoding);
    if (encoding === "gzip" && bytes.length > COMPRESS_SYNC_MAX_BYTES) {
      body = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
      headers.delete("content-length");
    } else {
      body = await compressBytes(bytes, encoding);
      headers.set("content-length", String(body.byteLength));
    }
  }
  // Unset first: Hono's setter would copy the old answer's headers (its length among them) over these.
  c.res = undefined;
  c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
});
