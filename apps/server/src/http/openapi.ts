import { createHash } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env, Schema } from "hono";
import { matchesIfNoneMatch, pickEncoding } from "./static-assets";

const OPENAPI_ENCODINGS = ["zstd", "gzip"] as const;
const ZSTD_LEVEL = 6;
const GZIP_LEVEL = 6;

interface CachedOpenApiDoc {
  raw: Uint8Array;
  zstd: Uint8Array;
  gzip: Uint8Array;
  etag: string;
}

/**
 * Registers an OpenAPI 3.1 endpoint that generates the schema document lazily once per app instance,
 * pre-compresses `zstd` and `gzip` variants, emits a weak `ETag`, handles `If-None-Match` (`304 Not Modified`),
 * and sets `Vary: Accept-Encoding`.
 */
export function registerCachedOpenApi31<E extends Env, S extends Schema, BasePath extends string>(
  api: OpenAPIHono<E, S, BasePath>,
  path: string,
  config: Parameters<OpenAPIHono<E, S, BasePath>["getOpenAPI31Document"]>[0],
): void {
  let cached: CachedOpenApiDoc | null = null;
  const getDoc = (): CachedOpenApiDoc => {
    if (cached) return cached;
    const doc = api.getOpenAPI31Document(config);
    const raw = new TextEncoder().encode(JSON.stringify(doc));
    const zstd = Bun.zstdCompressSync(raw, { level: ZSTD_LEVEL });
    const gzip = Bun.gzipSync(raw, { level: GZIP_LEVEL });
    const etag = `W/"${createHash("sha256").update(raw).digest("base64url").slice(0, 22)}"`;
    cached = { raw, zstd, gzip, etag };
    return cached;
  };

  api.get(path, (c) => {
    const doc = getDoc();
    c.header("vary", "Accept-Encoding", { append: true });
    c.header("etag", doc.etag);
    if (matchesIfNoneMatch(c.req.header("if-none-match"), doc.etag)) {
      return c.newResponse(null, 304);
    }
    const encoding = pickEncoding(c.req.header("accept-encoding"), OPENAPI_ENCODINGS);
    const body = encoding === "zstd" ? doc.zstd : encoding === "gzip" ? doc.gzip : doc.raw;
    c.header("content-type", "application/json");
    if (encoding) c.header("content-encoding", encoding);
    c.header("content-length", String(body.byteLength));
    if (c.req.method === "HEAD") {
      return c.newResponse(null, 200);
    }
    return c.newResponse(body as Uint8Array<ArrayBuffer>, 200);
  });
}
