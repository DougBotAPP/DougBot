import { promisify } from "node:util";
import { brotliCompress, constants, gzip, zstdCompress } from "node:zlib";
import type { AppLocale } from "@dougbot/i18n/locale";
import type { Context } from "hono";
import { pageLocale } from "./error-page";
import { pickEncoding } from "./static-assets";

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
const zstd = promisify(zstdCompress);
const encoder = new TextEncoder();
const PAGE_ENCODINGS = ["br", "zstd", "gzip"] as const;
type PageEncoding = (typeof PAGE_ENCODINGS)[number];

/** Fast, high-ratio levels for on-demand HTML compression: ~10x faster cold TTFB than max-level presets. */
const ZSTD_PAGE_LEVEL = 6;
const BROTLI_PAGE_QUALITY = 5;
const GZIP_PAGE_LEVEL = 6;

interface LocalizedPageEntry {
  plain: Uint8Array;
  encoded: Partial<Record<PageEncoding, Promise<Uint8Array>>>;
}

function compressEncoding(plain: Uint8Array, encoding: PageEncoding): Promise<Uint8Array> {
  const compressed =
    encoding === "zstd"
      ? zstd(plain, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_PAGE_LEVEL } })
      : encoding === "br"
        ? brotli(plain, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: BROTLI_PAGE_QUALITY,
              [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
              [constants.BROTLI_PARAM_SIZE_HINT]: plain.byteLength,
            },
          })
        : gz(plain, { level: GZIP_PAGE_LEVEL });
  return compressed.then((buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
}

/**
 * Answers a request for the app's page in a language other than the one it was built in, or null where the file as
 * built is the answer. Each language's HTML is localized once per build, and each content encoding is compressed
 * lazily on first demand (with single-flight deduplication).
 */
export function createLocalizedPage(file: string) {
  let built = "";
  let sourceHtml: Promise<string> | null = null;
  const made = new Map<AppLocale, Promise<LocalizedPageEntry>>();

  const readSource = (source: ReturnType<typeof Bun.file>): Promise<string> => {
    if (!sourceHtml) {
      const pending = source.text();
      sourceHtml = pending;
      pending.catch(() => {
        if (sourceHtml === pending) sourceHtml = null;
      });
    }
    return sourceHtml;
  };

  return async (c: Context): Promise<Response | null> => {
    // What a cache in front may keep depends on these, in English too.
    c.header("vary", "Accept-Language, Cookie", { append: true });
    const locale = BY_ADDRESS[c.req.path.replace(/\/+$/, "")] ?? pageLocale(c);
    if (locale === "en") return null;
    const source = Bun.file(file);
    if (!(await source.exists())) {
      built = "";
      sourceHtml = null;
      made.clear();
      return null;
    }
    const stamp = `${source.lastModified}:${source.size}`;
    if (stamp !== built) {
      built = stamp;
      sourceHtml = null;
      made.clear();
    }
    let page = made.get(locale);
    if (!page) {
      const pending = readSource(source).then(
        (html): LocalizedPageEntry => ({
          plain: encoder.encode(html.replace(BUILT, `<html lang="${locale}"`)),
          encoded: {},
        }),
      );
      made.set(locale, pending);
      // A read that failed is tried again by the next request.
      pending.catch(() => {
        if (made.get(locale) === pending) made.delete(locale);
      });
      page = pending;
    }
    const entry = await page;
    const encoding = pickEncoding(c.req.header("accept-encoding"), PAGE_ENCODINGS);
    let body: Uint8Array;
    if (!encoding) {
      body = entry.plain;
    } else {
      let compressed = entry.encoded[encoding];
      if (!compressed) {
        const pending = compressEncoding(entry.plain, encoding);
        entry.encoded[encoding] = pending;
        pending.catch(() => {
          if (entry.encoded[encoding] === pending) delete entry.encoded[encoding];
        });
        compressed = pending;
      }
      body = await compressed;
    }
    c.header("content-type", "text/html; charset=utf-8");
    c.header("vary", "Accept-Encoding", { append: true });
    if (encoding) c.header("content-encoding", encoding);
    return c.body(body as Uint8Array<ArrayBuffer>);
  };
}
