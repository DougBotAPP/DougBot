import { expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib";
import { HELP, HELP_PAGES } from "@dougbot/i18n/help";
import { createApp } from "../src/app";

function site() {
  const webDir = mkdtempSync(join(tmpdir(), "dougbot-site-"));
  const app = createApp({ edition: "selfhost", version: "test", modules: [], pingDatabase: async () => {}, webDir });
  return {
    app,
    deploy(build: number) {
      const file = join(webDir, "new.html");
      const html = `<html lang="en"><title>你好 ${build}</title></html>`;
      writeFileSync(file, html);
      utimesSync(file, 1700000000, 1700000000);
      renameSync(file, join(webDir, "index.html"));
      return html;
    },
    close: () => rmSync(webDir, { recursive: true, force: true }),
  };
}

for (const language of ["en", "pt-BR"]) {
  test(`replacing an equal-size page with a preserved modification time invalidates ${language} copies`, async () => {
    const { app, deploy, close } = site();
    try {
      let etag = "";
      for (let i = 0; i < 5; i++) {
        const html = deploy(i);
        const headers = { "accept-language": language, "if-none-match": etag };
        const res = await app.request("/", { headers });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(html.replace('lang="en"', `lang="${language}"`));
        if (language === "en") {
          etag = res.headers.get("etag") ?? "";
          expect(etag).toBeTruthy();
          expect((await app.request("/", { headers: { "if-none-match": etag } })).status).toBe(304);
        }
      }
    } finally {
      close();
    }
  });
}

test("68add6e907 8cc528815d: concurrent readers get their chosen language and only the encoding they accept", async () => {
  const { app, deploy, close } = site();
  try {
    const codings = [
      ["identity", null, (b: Buffer) => b],
      ["br, gzip, zstd", "br", brotliDecompressSync],
      ["br;q=0,*", "zstd", zstdDecompressSync],
      ["x-gzip, br;q=0.2", "gzip", gunzipSync],
    ] as const;
    for (let i = 0; i < 3; i++) {
      const html = deploy(i);
      const cases = [
        ["/docs", "pt-BR", "", "pt-BR"],
        ["/login", "en", "es", "es"],
        ["/termos/", "es", "de", "pt-BR"],
        ["/index.html", "fr", "ja", "ja"],
      ] as const;
      await Promise.all(
        cases.flatMap(([path, browser, cookie, locale]) =>
          codings.flatMap(([accept, coding, decode]) =>
            ["GET", "HEAD", "GET"].map(async (method) => {
              const res = await app.request(path, {
                method,
                headers: { "accept-language": browser, cookie: `agentes_locale=${cookie}`, "accept-encoding": accept },
              });
              expect(res.status).toBe(200);
              expect(res.headers.get("x-robots-tag")).toBe("noindex");
              expect(res.headers.get("cache-control")).toBe("no-cache");
              for (const key of ["Accept-Language", "Cookie", "Accept-Encoding"])
                expect(res.headers.get("vary")).toContain(key);
              expect(res.headers.get("content-encoding")).toBe(coding);
              const bytes = Buffer.from(await res.arrayBuffer());
              if (method === "HEAD") expect(bytes.length).toBe(0);
              else expect(decode(bytes).toString()).toBe(html.replace('lang="en"', `lang="${locale}"`));
            }),
          ),
        ),
      );
    }
  } finally {
    close();
  }
});

test("17aace3e1a f10e10300e: only a missing crawler file at the root skips the app page", async () => {
  const { app, deploy, close } = site();
  try {
    deploy(0);
    for (const file of [
      "robots.txt",
      "llms.txt",
      "llms-full.txt",
      "ads.txt",
      "app-ads.txt",
      "humans.txt",
      "security.txt",
      "sitemap.xml",
      "sitemap_index.xml",
      "sitemap-index.xml",
    ]) {
      for (const path of ["", "/wiki", "/a/b/c"]) {
        for (const method of ["GET", "HEAD"]) {
          const res = await app.request(`${path}/${file}?v=1`, { method, headers: { "accept-language": "fr" } });
          expect(res.status).toBe(path ? 200 : 404);
          if (path) expect(res.headers.get("x-robots-tag")).toBe("noindex");
        }
      }
    }
  } finally {
    close();
  }
});

test("ecf4829652: permanent help redirects can be reused across languages because the app localizes the target", async () => {
  const app = createApp({ edition: "selfhost", version: "test", modules: [], pingDatabase: async () => {} });
  for (const slug of ["", "/", "/constructor", "/absent", ...Object.keys(HELP_PAGES).map((page) => `/${page}`)]) {
    const target = Object.hasOwn(HELP_PAGES, slug.slice(1)) ? `/docs${slug}` : "/docs";
    for (const language of Object.keys(HELP))
      for (const query of ["", "?lang=en", `?lang=${language}`]) {
        const res = await app.request(`/help${slug}${query}`, {
          headers: { "accept-language": `${language},en;q=0.1` },
        });
        expect([res.status, res.headers.get("location")]).toEqual([301, target]);
      }
  }
});
