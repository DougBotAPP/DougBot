import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { createApp } from "../src/app";

/**
 * The app's page says the reader's language (`http/page-lang.ts`): Chrome offered to translate the install guide,
 * shown in Portuguese, from the English its HTML claimed. The page under test is the web app's own index.html.
 */
const INDEX = readFileSync(join(import.meta.dir, "../../web/index.html"), "utf8");
let dir: string;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "agentes-page-lang-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");
  app = createApp({ edition: "selfhost", version: "test", modules: [], pingDatabase: async () => {}, webDir: dir });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PT = "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7";
const ask = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });
const langOf = (html: string) => /<html lang="([^"]*)"/.exec(html)?.[1];
const lang = async (path: string, headers: Record<string, string> = {}) =>
  langOf(await (await ask(path, headers)).text());

describe("the app's page says the reader's language", () => {
  test("by the browser's languages, at every address that is the app's page", async () => {
    for (const path of ["/docs/install-on-a-server", "/docs", "/", "/index.html", "/login"])
      expect({ path, lang: await lang(path, { "accept-language": PT }) }).toEqual({ path, lang: "pt-BR" });
    expect(await lang("/docs/install-on-a-server", { "accept-language": "es-MX,es;q=0.9" })).toBe("es");
    expect(await lang("/docs/install-on-a-server", { "accept-language": "en-US" })).toBe("en");
    expect(await lang("/docs/install-on-a-server")).toBe("en");
  });

  test("the language picked on the landing comes before the browser's", async () => {
    expect(await lang("/docs/install-on-a-server", { cookie: "agentes_locale=pt-BR", "accept-language": "en" })).toBe(
      "pt-BR",
    );
  });

  test("a legal page is in its address's language, whoever reads it", async () => {
    expect(await lang("/termos", { "accept-language": "en" })).toBe("pt-BR");
    expect(await lang("/privacidade")).toBe("pt-BR");
    expect(await lang("/terms", { "accept-language": PT })).toBe("en");
    expect(await lang("/privacy/", { "accept-language": PT })).toBe("en");
  });

  test("only the language changes, with the page's headers, and a cache is told what the answer depends on", async () => {
    const res = await ask("/docs/install-on-a-server", { "accept-language": PT });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("vary")).toContain("Accept-Language");
    expect(res.headers.get("vary")).toContain("Cookie");
    expect(await res.text()).toBe(INDEX.replace('<html lang="en"', '<html lang="pt-BR"'));
    const english = await ask("/docs/install-on-a-server", { "accept-language": "en" });
    expect(english.headers.get("vary")).toContain("Accept-Language");
  });

  test("it goes compressed to a browser that takes it", async () => {
    const br = await ask("/docs", { "accept-language": PT, "accept-encoding": "gzip, deflate, br" });
    expect(br.headers.get("content-encoding")).toBe("br");
    expect(br.headers.get("vary")).toContain("Accept-Encoding");
    expect(langOf(brotliDecompressSync(await br.arrayBuffer()).toString())).toBe("pt-BR");
    const zipped = await ask("/docs", { "accept-language": PT, "accept-encoding": "gzip" });
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(langOf(gunzipSync(await zipped.arrayBuffer()).toString())).toBe("pt-BR");
  });

  test("a new build's page is read again, and other files go as they are", async () => {
    writeFileSync(join(dir, "index.html"), `${INDEX}<!-- new build -->`);
    expect(await (await ask("/", { "accept-language": PT })).text()).toContain("<!-- new build -->");
    expect(await (await ask("/assets/app.js", { "accept-language": PT })).text()).toBe("console.log(1)");
  });
});
