import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { BRAND_NAME, brandName } from "../src/brand";
import { LOCALE_CODES } from "../src/locale";

const I18N_DIR = resolve(import.meta.dir, "..");

/** Runs an inline snippet in a fresh Bun subprocess so module-level lazy caches start completely empty. */
function runFresh<T>(script: string): T {
  const proc = Bun.spawnSync(["bun", "-e", script], {
    cwd: I18N_DIR,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Subprocess failed (${proc.exitCode}):\n${proc.stderr.toString()}`);
  }
  return JSON.parse(proc.stdout.toString().trim()) as T;
}

describe("lazy locale loading in @dougbot/i18n", () => {
  test("importing @dougbot/i18n and enumerating keys loads zero locales", () => {
    const state = runFresh<{
      afterImport: { raw: string[]; branded: string[]; resources: string[] };
      afterKeys: { raw: string[]; branded: string[]; resources: string[] };
      stringsKeys: string[];
      resourcesKeys: string[];
      hasPtBR: boolean;
      hasJa: boolean;
    }>(`
      const mod = await import("./src/index.ts");
      const { loadedLocaleState } = await import("./src/lazy-resources.ts");
      const afterImport = loadedLocaleState();
      const stringsKeys = Object.keys(mod.STRINGS);
      const resourcesKeys = Object.keys(mod.resources);
      const hasPtBR = "pt-BR" in mod.resources;
      const hasJa = "ja" in mod.STRINGS;
      const afterKeys = loadedLocaleState();
      console.log(JSON.stringify({ afterImport, afterKeys, stringsKeys, resourcesKeys, hasPtBR, hasJa }));
    `);

    expect(state.afterImport).toEqual({ raw: [], branded: [], resources: [] });
    expect(state.afterKeys).toEqual({ raw: [], branded: [], resources: [] });
    expect(state.stringsKeys).toEqual([...LOCALE_CODES]);
    expect(state.resourcesKeys).toEqual([...LOCALE_CODES]);
    expect(state.hasPtBR).toBe(true);
    expect(state.hasJa).toBe(true);
  });

  test("serverText('pt-BR', ...) loads only pt-BR raw strings without branding/filling full trees or loading other locales", () => {
    const state = runFresh<{
      value: string;
      pluralZero: string;
      pluralOne: string;
      pluralMany: string;
      afterPtBR: { raw: string[]; branded: string[]; resources: string[] };
      afterJaResource: { raw: string[]; branded: string[]; resources: string[] };
      afterEnProxy: { raw: string[]; branded: string[]; resources: string[] };
      enSave: string;
    }>(`
      const mod = await import("./src/index.ts");
      const { loadedLocaleState } = await import("./src/lazy-resources.ts");
      const value = mod.serverText("pt-BR", "common.save");
      const pluralZero = mod.serverText("pt-BR", "work.duration.minutes", { count: "0" });
      const pluralOne = mod.serverText("pt-BR", "work.duration.minutes", { count: "1" });
      const pluralMany = mod.serverText("pt-BR", "work.duration.minutes", { count: "1000000" });
      const afterPtBR = loadedLocaleState();
      void mod.resources.ja.translation;
      const afterJaResource = loadedLocaleState();
      const enSave = mod.en.common.save;
      const afterEnProxy = loadedLocaleState();
      console.log(JSON.stringify({ value, pluralZero, pluralOne, pluralMany, afterPtBR, afterJaResource, afterEnProxy, enSave }));
    `);

    expect(state.value.length).toBeGreaterThan(0);
    expect(state.pluralZero).not.toBe(state.pluralOne);
    expect(state.pluralMany).toBeTruthy();
    expect(state.afterPtBR).toEqual({ raw: ["pt-BR"], branded: [], resources: [] });
    expect(state.afterJaResource).toEqual({ raw: ["pt-BR", "ja"], branded: ["ja"], resources: ["ja"] });
    expect(state.afterEnProxy).toEqual({ raw: ["pt-BR", "ja", "en"], branded: ["ja"], resources: ["ja"] });
    expect(state.enSave).toBe("Save");
  });

  test("serverText matches branded resources, plurals, KEPT_KEYS, branding, and English fallback across locales", async () => {
    const { resources, serverText, STRINGS } = await import("../src/index");
    const sampleLocales = ["pt-BR", "en", "es", "fr", "pl", "ru", "ja"] as const;

    for (const code of sampleLocales) {
      // Basic string parity with resources[code].translation
      const expectedSave = (resources[code].translation.common as Record<string, string>).save ?? "";
      expect(expectedSave.length).toBeGreaterThan(0);
      expect(serverText(code, "common.save")).toBe(expectedSave);

      // Branded string parity (no unrenamed upstream product name)
      const expectedTabTitle = (resources[code].translation.app as Record<string, string>).tabTitle ?? "";
      expect(expectedTabTitle.length).toBeGreaterThan(0);
      expect(serverText(code, "app.tabTitle")).toBe(expectedTabTitle);
      expect(serverText(code, "app.tabTitle")).toContain(BRAND_NAME);

      // KEPT_KEYS stay unrenamed
      const keptExpected =
        ((STRINGS[code].settings as Record<string, Record<string, string>>).about as Record<string, string>).basedOn ??
        "";
      expect(keptExpected.length).toBeGreaterThan(0);
      expect(serverText(code, "settings.about.basedOn")).toBe(keptExpected);

      // Unknown key falls back cleanly to key itself
      expect(serverText(code, "nonexistent.lazy.test.key")).toBe("nonexistent.lazy.test.key");
    }

    // Plural rules parity for Slavic (pl, ru), Romance (pt-BR, es, fr), CJK (ja), and English
    for (const code of sampleLocales) {
      for (const count of ["0", "1", "2", "5", "11", "21", "1000000"]) {
        const text = serverText(code, "work.duration.minutes", { count });
        expect(text).not.toBe("work.duration.minutes");
        expect(text.length).toBeGreaterThan(0);
      }
    }
  });

  test("lazy materialization while a client product name is active never poisons cached default BRAND_NAME strings", () => {
    const result = runFresh<{
      activeBrand: string;
      frTabWhileActive: string;
      frServerTextWhileActive: string;
      frTabAfterReset: string;
      esTabAfterReset: string;
    }>(`
      const { resources, serverText, setClientProductName, brandName } = await import("./src/index.ts");
      setClientProductName("Padaria Aurora");
      const activeBrand = brandName();
      const frTabWhileActive = (resources.fr.translation.app as Record<string, string>).tabTitle;
      const frServerTextWhileActive = serverText("fr", "app.tabTitle");
      setClientProductName(null);
      const frTabAfterReset = (resources.fr.translation.app as Record<string, string>).tabTitle;
      const esTabAfterReset = (resources.es.translation.app as Record<string, string>).tabTitle;
      console.log(JSON.stringify({ activeBrand, frTabWhileActive, frServerTextWhileActive, frTabAfterReset, esTabAfterReset }));
    `);

    expect(brandName()).toBe(BRAND_NAME);
    expect(result.activeBrand).toBe("Padaria Aurora");
    expect(result.frTabWhileActive).toContain(BRAND_NAME);
    expect(result.frTabWhileActive).not.toContain("Padaria Aurora");
    expect(result.frServerTextWhileActive).toBe(result.frTabWhileActive);
    expect(result.frTabAfterReset).toBe(result.frTabWhileActive);
    expect(result.esTabAfterReset).toContain(BRAND_NAME);
  });
});
