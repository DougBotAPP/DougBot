import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { en as directEn } from "../src/en";
import { BRAND_NAME, brandTree, en, ptBR, resources, STRINGS, serverText, setClientProductName } from "../src/index";
import {
  resources as browserResources,
  serverText as browserServerText,
  STRINGS as browserStrings,
} from "../src/index.browser";
import { loadStrings } from "../src/load";
import { type AppLocale, LOCALE_CODES } from "../src/locale";
import { ptBR as directPtBR } from "../src/pt-BR";

const PKG_DIR = resolve(import.meta.dir, "..");
const INDEX_PATH = join(PKG_DIR, "src", "index.ts");

const tempDirs: string[] = [];
afterEach(() => {
  setClientProductName(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("lazy locale loading in @dougbot/i18n", () => {
  test("importing @dougbot/i18n loads zero locale trees eagerly and materializes only accessed locales", () => {
    const script = `
      const mod = await import(${JSON.stringify(INDEX_PATH)});
      const { LOCALE_CODES } = await import(${JSON.stringify(join(PKG_DIR, "src", "locale.ts"))});
      const lazyKeys = (obj) =>
        LOCALE_CODES.filter((code) => typeof Object.getOwnPropertyDescriptor(obj, code)?.get === "function");
      const loadedKeys = (obj) =>
        LOCALE_CODES.filter((code) => Object.getOwnPropertyDescriptor(obj, code)?.value !== undefined);

      const rssAfterImportMb = Math.round((process.memoryUsage.rss() / 1024 / 1024) * 10) / 10;
      const resourceKeys = Object.keys(mod.resources);
      const stringKeys = Object.keys(mod.STRINGS);
      const initialLazyResources = lazyKeys(mod.resources);
      const initialLazyStrings = lazyKeys(mod.STRINGS);

      const esSave = mod.serverText("es", "common.save");
      const afterEsLoaded = loadedKeys(mod.resources);
      const afterEsLazy = lazyKeys(mod.resources);
      const afterEsStringsLazy = lazyKeys(mod.STRINGS);

      const ptSave = mod.serverText("pt-BR", "common.save");
      const afterPtLoaded = loadedKeys(mod.resources);

      console.log(JSON.stringify({
        rssAfterImportMb,
        resourceKeys,
        stringKeys,
        initialLazyResourcesCount: initialLazyResources.length,
        initialLazyStringsCount: initialLazyStrings.length,
        esSave,
        afterEsLoaded,
        afterEsLazyCount: afterEsLazy.length,
        afterEsStringsLazyCount: afterEsStringsLazy.length,
        ptSave,
        afterPtLoaded,
      }));
    `;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: PKG_DIR,
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const out = JSON.parse(proc.stdout.toString().trim()) as {
      rssAfterImportMb: number;
      resourceKeys: string[];
      stringKeys: string[];
      initialLazyResourcesCount: number;
      initialLazyStringsCount: number;
      esSave: string;
      afterEsLoaded: string[];
      afterEsLazyCount: number;
      afterEsStringsLazyCount: number;
      ptSave: string;
      afterPtLoaded: string[];
    };

    expect(out.resourceKeys).toEqual([...LOCALE_CODES]);
    expect(out.stringKeys).toEqual([...LOCALE_CODES]);
    expect(out.initialLazyResourcesCount).toBe(LOCALE_CODES.length);
    expect(out.initialLazyStringsCount).toBe(LOCALE_CODES.length);
    expect(out.rssAfterImportMb).toBeLessThan(80);
    expect(out.esSave.length).toBeGreaterThan(0);
    expect(out.afterEsLoaded).toEqual(["es"]);
    expect(out.afterEsLazyCount).toBe(LOCALE_CODES.length - 1);
    expect(out.afterEsStringsLazyCount).toBe(LOCALE_CODES.length);
    expect(out.ptSave.length).toBeGreaterThan(0);
    expect(out.afterPtLoaded).toEqual(["pt-BR", "es"]);
  });

  test("all 14 locales match the browser ESM entrypoint and loadStrings identically", async () => {
    expect(Object.keys(STRINGS)).toEqual([...LOCALE_CODES]);
    expect(Object.keys(resources)).toEqual([...LOCALE_CODES]);
    for (const code of LOCALE_CODES) {
      expect(STRINGS[code]).toEqual(browserStrings[code]);
      expect(resources[code]).toEqual(browserResources[code]);
      expect(serverText(code, "common.save")).toBe(browserServerText(code, "common.save"));
      expect(resources[code].translation).toEqual(await loadStrings[code]());
    }
  });

  test("en and ptBR lazy proxies match their direct module exports", () => {
    expect(Object.keys(en)).toEqual(Object.keys(directEn));
    expect(Object.keys(ptBR)).toEqual(Object.keys(directPtBR));
    expect(en.common.save).toBe(directEn.common.save);
    expect(ptBR.common.save).toBe(directPtBR.common.save);
    expect(brandTree(en)).toEqual(brandTree(directEn));
    expect(en).toEqual(directEn);
    expect(ptBR).toEqual(directPtBR);
  });

  test("serverText preserves fallback to English for unknown keys and unknown locales", () => {
    expect(serverText("ja", "does.not.exist.anywhere")).toBe("does.not.exist.anywhere");
    expect(serverText("xx" as AppLocale, "common.save")).toBe(serverText("en", "common.save"));
  });

  test("lazy locale branding stays pinned to BRAND_NAME even if setClientProductName is active on first load", () => {
    const script = `
      const mod = await import(${JSON.stringify(INDEX_PATH)});
      mod.setClientProductName("Padaria Aurora");
      const titleDuringOverride = mod.serverText("fr", "app.tabTitle");
      const stringsTitle = mod.STRINGS.fr.app.tabTitle;
      const explicitBrand = mod.brandText("Welcome to agentes.chat");
      mod.setClientProductName(null);
      const titleAfterReset = mod.serverText("fr", "app.tabTitle");
      console.log(JSON.stringify({ titleDuringOverride, stringsTitle, explicitBrand, titleAfterReset }));
    `;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: PKG_DIR,
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const out = JSON.parse(proc.stdout.toString().trim()) as {
      titleDuringOverride: string;
      stringsTitle: string;
      explicitBrand: string;
      titleAfterReset: string;
    };
    expect(out.titleDuringOverride).toContain(BRAND_NAME);
    expect(out.titleDuringOverride).not.toContain("Padaria Aurora");
    expect(out.stringsTitle).toContain(BRAND_NAME);
    expect(out.explicitBrand).toBe("Welcome to Padaria Aurora");
    expect(out.titleAfterReset).toBe(out.titleDuringOverride);
  });

  test("concurrent Promise.all requests across all 14 locales resolve cleanly in a fresh process", () => {
    const script = `
      const mod = await import(${JSON.stringify(INDEX_PATH)});
      const { LOCALE_CODES } = await import(${JSON.stringify(join(PKG_DIR, "src", "locale.ts"))});
      const results = await Promise.all(
        LOCALE_CODES.map(async (code) => [code, mod.serverText(code, "common.save")]),
      );
      console.log(JSON.stringify(Object.fromEntries(results)));
    `;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: PKG_DIR,
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const out = JSON.parse(proc.stdout.toString().trim()) as Record<AppLocale, string>;
    for (const code of LOCALE_CODES) {
      expect(out[code]).toBe(serverText(code, "common.save"));
    }
  });

  test("standalone Bun.build(--target=bun) bundle resolves lazy locales with no external JSON files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-i18n-bundle-"));
    tempDirs.push(dir);
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      `import { serverText } from ${JSON.stringify(INDEX_PATH)};
console.log(JSON.stringify({
  en: serverText("en", "common.save"),
  ptBR: serverText("pt-BR", "common.save"),
  ja: serverText("ja", "common.save"),
  ru: serverText("ru", "common.save"),
}));
`,
    );
    const built = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      outdir: dir,
      naming: "standalone.js",
    });
    expect(built.success).toBe(true);
    const proc = Bun.spawnSync(["bun", join(dir, "standalone.js")], {
      cwd: dir,
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const out = JSON.parse(proc.stdout.toString().trim()) as Record<string, string>;
    expect(out).toEqual({
      en: serverText("en", "common.save"),
      ptBR: serverText("pt-BR", "common.save"),
      ja: serverText("ja", "common.save"),
      ru: serverText("ru", "common.save"),
    });
  });
});
