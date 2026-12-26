import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { cachesEnabled } from "@dougbot/engine";
import type { AppLocale } from "@dougbot/i18n/locale";
import type { Context } from "hono";
import { pageLocale } from "./error-page";
import { matchesIfNoneMatch, pickEncoding } from "./static-assets";

/**
 * The web app's page (`index.html`) under the reader's language. It is built saying `lang="en"`, which a browser
 * reads before the app starts, and then offers to translate a page already in the reader's own words. The language is
 * the one the app will show: the landing's cookie, else `Accept-Language`, else English (the choice only the browser
 * keeps is applied by index.html itself). The legal pages are in their address's language.
 */

const BUILT = '<html lang="en"';
const BY_ADDRESS: Record<string, AppLocale> = {
  "/termos": "pt-BR",
  "/privacidade": "pt-BR",
  "/terms": "en",
  "/privacy": "en",
};

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);
const PAGE_ENCODINGS = ["br", "zstd", "gzip"] as const;
const ZSTD_PAGE_LEVEL = 6;
const BROTLI_PAGE_QUALITY = 5;
const STAT_TTL_MS = 5_000;

async function inLanguage(html: string, locale: AppLocale) {
  const plain = new TextEncoder().encode(html.replace(BUILT, `<html lang="${locale}"`));
  const [zst, br, gzipped] = await Promise.all([
    Bun.zstdCompress(plain, { level: ZSTD_PAGE_LEVEL }),
    brotli(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_PAGE_QUALITY } }),
    gz(plain),
  ]);
  return {
    plain,
    zstd: new Uint8Array(zst.buffer, zst.byteOffset, zst.byteLength) as Uint8Array<ArrayBuffer>,
    br: new Uint8Array(br.buffer, br.byteOffset, br.byteLength) as Uint8Array<ArrayBuffer>,
    gzip: new Uint8Array(gzipped.buffer, gzipped.byteOffset, gzipped.byteLength) as Uint8Array<ArrayBuffer>,
  };
}

export interface LocalizedPageOptions {
  /** Minimum interval between `stat()` checks when caching is enabled (default 5 s when `cachesEnabled()`). */
  statTtlMs?: number;
  now?: () => number;
}

/**
 * Answers a request for the app's page in a language other than the one it was built in, or null where the file as
 * built is the answer. Each language is made once for each build of the file, compressed as the build's own copies.
 */
export function createLocalizedPage(file: string, options?: LocalizedPageOptions) {
  const now = options?.now ?? Date.now;
  let built = "";
  let exists = false;
  let statCheckedAt = Number.NEGATIVE_INFINITY;
  const made = new Map<AppLocale, ReturnType<typeof inLanguage>>();
  return async (c: Context): Promise<Response | null> => {
    // What a cache in front may keep depends on these, in English too.
    c.header("vary", "Accept-Language, Cookie", { append: true });
    const locale = BY_ADDRESS[c.req.path.replace(/\/+$/, "")] ?? pageLocale(c);
    if (locale === "en") return null;
    const ttl = options?.statTtlMs ?? (cachesEnabled() ? STAT_TTL_MS : 0);
    const current = now();
    if (!built || ttl === 0 || current - statCheckedAt >= ttl) {
      const source = Bun.file(file);
      exists = await source.exists();
      statCheckedAt = current;
      if (!exists) {
        built = "";
        made.clear();
        return null;
      }
      const stamp = `${source.lastModified}:${source.size}`;
      if (stamp !== built) {
        built = stamp;
        made.clear();
      }
    } else if (!exists) {
      return null;
    }
    const etag = `W/"${built}-${locale}"`;
    c.header("content-type", "text/html; charset=utf-8");
    c.header("vary", "Accept-Encoding", { append: true });
    c.header("etag", etag);
    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return c.newResponse(null, 304);
    }
    let page = made.get(locale);
    if (!page) {
      page = Bun.file(file)
        .text()
        .then((html) => inLanguage(html, locale));
      made.set(locale, page);
      // A read that failed is tried again by the next request.
      page.catch(() => made.delete(locale));
    }
    const copies = await page;
    const encoding = pickEncoding(c.req.header("accept-encoding"), PAGE_ENCODINGS);
    if (encoding) c.header("content-encoding", encoding);
    return c.body(copies[encoding ?? "plain"]);
  };
}
