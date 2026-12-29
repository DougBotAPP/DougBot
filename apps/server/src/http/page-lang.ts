import { promisify } from "node:util";
import { brotliCompress, constants, gzip, zstdCompress } from "node:zlib";
import type { AppLocale } from "@dougbot/i18n/locale";
import type { Context } from "hono";
import { pageLocale } from "./error-page";
import { pickEncoding, type SupportedEncoding, statFile } from "./static-assets";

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
const PAGE_ENCODINGS = ["br", "zstd", "gzip"] as const;
const ZSTD_PAGE_LEVEL = 19;

function copies(html: string, locale: AppLocale) {
  const plain = new TextEncoder().encode(html.replace(BUILT, `<html lang="${locale}"`));
  const compressed = new Map<SupportedEncoding, Promise<Blob>>();
  async function encode(encoding: SupportedEncoding) {
    if (encoding === "br") return new Blob([await brotli(plain)]);
    if (encoding === "gzip") return new Blob([await gz(plain)]);
    return new Blob([await zstd(plain, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_PAGE_LEVEL } })]);
  }
  return (encoding: SupportedEncoding | null) => {
    if (!encoding) return plain;
    let copy = compressed.get(encoding);
    if (!copy) {
      copy = encode(encoding);
      compressed.set(encoding, copy);
      copy.catch(() => compressed.delete(encoding));
    }
    return copy;
  };
}

function pageBuild(html: string) {
  const made = new Map<AppLocale, ReturnType<typeof copies>>();
  return (locale: AppLocale, encoding: SupportedEncoding | null) => {
    let page = made.get(locale);
    if (!page) {
      page = copies(html, locale);
      made.set(locale, page);
    }
    return page(encoding);
  };
}

export function createLocalizedPage(file: string) {
  let stamp: string | undefined;
  let source: Promise<ReturnType<typeof pageBuild>> | undefined;
  return async (c: Context): Promise<Response | null> => {
    c.header("vary", "Accept-Language, Cookie", { append: true });
    const locale = BY_ADDRESS[c.req.path.replace(/\/+$/, "")] ?? pageLocale(c);
    if (locale === "en") return null;
    const info = await statFile(file);
    if (!info || info.isDirectory) return null;
    const encoding = pickEncoding(c.req.header("accept-encoding"), PAGE_ENCODINGS);
    let body = null;
    if (c.req.method !== "HEAD") {
      if (!source || stamp !== info.stamp) {
        stamp = info.stamp;
        const pending = Bun.file(file).text().then(pageBuild);
        source = pending;
        // A failed read can be retried, but cannot evict a newer build.
        pending.catch(() => {
          if (source === pending) source = undefined;
        });
      }
      const page = await source;
      body = await page(locale, encoding);
    }
    c.header("content-type", "text/html; charset=utf-8");
    c.header("vary", "Accept-Encoding", { append: true });
    if (encoding) c.header("content-encoding", encoding);
    return body === null ? c.body(null) : c.body(body);
  };
}
