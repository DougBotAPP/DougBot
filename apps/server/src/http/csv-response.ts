import type { Context } from "hono";
import { COMPRESS_MIN_BYTES } from "./compress";
import { pickEncoding } from "./static-assets";

const CSV_ENCODINGS = ["zstd", "gzip"] as const;
const ZSTD_LEVEL = 1;
const GZIP_LEVEL = 3;

/**
 * Returns a UTF-8 CSV download response, compressing payloads of at least `COMPRESS_MIN_BYTES` when the client
 * advertises `zstd` or `gzip` in `Accept-Encoding`. Requests without a matching `Accept-Encoding` receive raw UTF-8
 * unchanged.
 */
export function csvResponse(
  c: Context,
  csv: string,
  contentDisposition: string,
  extraHeaders?: Record<string, string>,
) {
  const headers: Record<string, string> = {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": contentDisposition,
    Vary: "Accept-Encoding",
    ...extraHeaders,
  };
  const encoding = pickEncoding(c.req.header("accept-encoding"), CSV_ENCODINGS);
  if (encoding && Buffer.byteLength(csv, "utf8") >= COMPRESS_MIN_BYTES) {
    const raw = Buffer.from(csv, "utf8");
    const compressed =
      encoding === "zstd" ? Bun.zstdCompressSync(raw, { level: ZSTD_LEVEL }) : Bun.gzipSync(raw, { level: GZIP_LEVEL });
    headers["Content-Encoding"] = encoding;
    headers["Content-Length"] = String(compressed.byteLength);
    return c.body(compressed as Uint8Array<ArrayBuffer>, 200, headers);
  }
  return c.body(csv, 200, headers);
}
