import { describe, expect, test } from "bun:test";
import path from "node:path";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { FEATURES, loadFeatureLocale, loadFeatureLocaleAsync } from "../src/features/i18n/locales";
import {
  createLocaleSwitcher,
  isLocaleStrings,
  type LocaleResourceBundle,
  readLocaleAsset,
  readLocaleAssetSync,
} from "../src/i18n/locale-asset";
import { isLocaleAssetFile, LOCALE_ASSET_CODES, resolveLocaleAssetRequest } from "../src/i18n/locale-asset-transformer";
import { loadMobileLocale, loadMobileLocaleAsync, MOBILE, withMobileKeys } from "../src/i18n/merge";

const WORKSPACE_ROOT = path.resolve(import.meta.dir, "../../..");
const PROJECT_ROOT = path.resolve(import.meta.dir, "..");

describe("locale asset Metro transformer helpers", () => {
  test("matches only the 36 non-default locale JSONs across shared, mobile base, and feature trees", () => {
    expect(LOCALE_ASSET_CODES).toHaveLength(12);
    for (const code of LOCALE_ASSET_CODES) {
      expect(isLocaleAssetFile(`../../packages/i18n/src/locales/${code}.json`)).toBe(true);
      expect(isLocaleAssetFile(`packages/i18n/src/locales/${code}.json`)).toBe(true);
      expect(isLocaleAssetFile(`src/i18n/locales/${code}.json`)).toBe(true);
      expect(isLocaleAssetFile(`src/features/i18n/locales/${code}.json`)).toBe(true);
      expect(isLocaleAssetFile(`apps\\mobile\\src\\i18n\\locales\\${code}.json`)).toBe(true);
    }
    for (const excluded of [
      "package.json",
      "apps/mobile/package.json",
      "packages/i18n/glossary.json",
      "assets/locales/es.json",
      "assets/locales/en.json",
      "src/i18n/locales/en.json",
      "src/i18n/locales/pt-BR.json",
      "src/i18n/locales/es.source.json",
      "src/features/i18n/locales/shared.source.json",
      "packages/i18n/src/locales/ru.source.json",
    ]) {
      expect(isLocaleAssetFile(excluded)).toBe(false);
    }
  });

  test("dev middleware resolves only allowlisted locale assets and refuses path traversal", () => {
    expect(
      resolveLocaleAssetRequest("/assets/src/i18n/locales/es.json?platform=ios&hash=abc", PROJECT_ROOT, WORKSPACE_ROOT),
    ).toBe(path.join(PROJECT_ROOT, "src/i18n/locales/es.json"));
    expect(
      resolveLocaleAssetRequest(
        "/assets/src/features/i18n/locales/zh-Hans.json?platform=android",
        PROJECT_ROOT,
        WORKSPACE_ROOT,
      ),
    ).toBe(path.join(PROJECT_ROOT, "src/features/i18n/locales/zh-Hans.json"));
    expect(
      resolveLocaleAssetRequest(
        "/assets?unstable_path=..%2F..%2Fpackages%2Fi18n%2Fsrc%2Flocales%2Fru.json&platform=ios",
        PROJECT_ROOT,
        WORKSPACE_ROOT,
      ),
    ).toBe(path.join(WORKSPACE_ROOT, "packages/i18n/src/locales/ru.json"));

    for (const blocked of [
      "/assets/package.json",
      "/assets/../../package.json",
      "/assets/../../../../etc/passwd",
      "/assets?unstable_path=..%2F..%2F..%2F..%2Fetc%2Fpasswd",
      "/assets/assets/locales/es.json",
      "/src/i18n/locales/es.json",
    ]) {
      expect(resolveLocaleAssetRequest(blocked, PROJECT_ROOT, WORKSPACE_ROOT)).toBeNull();
    }
  });
});

describe("locale asset runtime loader", () => {
  test("passes through parsed objects directly in Bun unit tests", async () => {
    const sample: LocaleStrings = { hello: "Hola" };
    expect(isLocaleStrings(sample)).toBe(true);
    expect(isLocaleStrings(42)).toBe(false);
    expect(isLocaleStrings("/assets/es.json")).toBe(false);
    expect(isLocaleStrings({ uri: "/assets/es.json" })).toBe(false);
    expect(readLocaleAssetSync(sample)).toBe(sample);
    expect(await readLocaleAsset(sample)).toBe(sample);
  });

  test("reads native Metro asset IDs synchronously when already unpacked on disk, or downloads offline otherwise", async () => {
    let downloaded = 0;
    const unpackedRuntime = {
      fromModule: () => ({
        localUri: "file:///var/mobile/es.json",
        uri: "file:///var/mobile/es.json",
        downloadAsync: async () => {
          downloaded++;
        },
      }),
      readFileSync: () => JSON.stringify({ greeting: "Bonjour" }),
      readFile: async () => JSON.stringify({ greeting: "Bonjour" }),
    };
    expect(readLocaleAssetSync(7, unpackedRuntime)).toEqual({ greeting: "Bonjour" });
    expect(await readLocaleAsset(7, unpackedRuntime)).toEqual({ greeting: "Bonjour" });
    expect(downloaded).toBe(0);

    const packedAsset = {
      localUri: null as string | null,
      uri: "file:///android_res/raw/es.json",
      downloadAsync: async () => {
        downloaded++;
        packedAsset.localUri = "file:///cache/ExponentAsset-es.json";
      },
    };
    const packedRuntime = {
      fromModule: () => packedAsset,
      readFileSync: () => {
        throw new Error("should not read synchronously when localUri is null");
      },
      readFile: async (uri: string) => {
        expect(uri).toBe("file:///cache/ExponentAsset-es.json");
        return JSON.stringify({ greeting: "Hallo" });
      },
    };
    expect(readLocaleAssetSync(8, packedRuntime)).toBeNull();
    expect(await readLocaleAsset(8, packedRuntime)).toEqual({ greeting: "Hallo" });
    expect(downloaded).toBe(1);
  });

  test("loads web asset URLs and virtual assets via fetch and surfaces HTTP failures", async () => {
    const fakeFetch = (async (url: string | URL | Request) => {
      if (String(url).includes("missing")) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({ greeting: "Ciao" }), { status: 200 });
    }) as unknown as typeof fetch;

    expect(readLocaleAssetSync("/assets/it.json", { fetch: fakeFetch })).toBeNull();
    expect(await readLocaleAsset("/assets/it.json", { fetch: fakeFetch })).toEqual({ greeting: "Ciao" });
    expect(await readLocaleAsset({ uri: "/assets/it.json" }, { fetch: fakeFetch })).toEqual({ greeting: "Ciao" });
    await expect(readLocaleAsset("/assets/missing.json", { fetch: fakeFetch })).rejects.toThrow("404");
  });

  test("rapid locale switches only apply the latest choice and swallow async asset failures", async () => {
    const bundles = new Map<string, LocaleResourceBundle>();
    let current = "en";
    let resolveEs!: (b: LocaleResourceBundle) => void;
    let resolveFr!: (b: LocaleResourceBundle) => void;
    const switcher = createLocaleSwitcher<"en" | "pt-BR" | "es" | "fr" | "de">({
      hasBundle: (code) => bundles.has(code),
      addBundle: (code, bundle) => {
        bundles.set(code, bundle);
      },
      changeLanguage: async (code) => {
        current = code;
      },
      loadSync: (code) => (code === "pt-BR" ? { translation: { hi: "Oi" } } : null),
      loadAsync: (code) => {
        if (code === "es") {
          return new Promise((resolve) => {
            resolveEs = resolve;
          });
        }
        if (code === "fr") {
          return new Promise((resolve) => {
            resolveFr = resolve;
          });
        }
        return Promise.reject(new Error("asset unreadable"));
      },
    });

    // Rapid es -> fr where fr resolves before es: fr stays active even after es finishes.
    const pEs = switcher("es");
    const pFr = switcher("fr");
    resolveFr({ translation: { hi: "Bonjour" } });
    await pFr;
    expect(current).toBe("fr");
    resolveEs({ translation: { hi: "Hola" } });
    await pEs;
    expect(current).toBe("fr");
    expect(bundles.has("es")).toBe(true);

    // Sync locale (pt-BR) applies immediately, and a failed async load keeps the current locale without throwing.
    await switcher("pt-BR");
    expect(current).toBe("pt-BR");
    await switcher("de");
    expect(current).toBe("pt-BR");
  });
});

describe("all 14 locales parity", () => {
  test("every locale loads identically via sync getters and async loaders and merges with shared + mobile keys", async () => {
    for (const code of LOCALE_CODES) {
      const [mobileAsync, featureAsync] = await Promise.all([
        loadMobileLocaleAsync(code),
        loadFeatureLocaleAsync(code),
      ]);
      expect(mobileAsync).toEqual(loadMobileLocale(code));
      expect(mobileAsync).toEqual(MOBILE[code]);
      expect(featureAsync).toEqual(loadFeatureLocale(code));
      expect(featureAsync).toEqual(FEATURES[code]);

      const shared =
        code === "en"
          ? (await import("@dougbot/i18n/en")).en
          : code === "pt-BR"
            ? (await import("@dougbot/i18n/pt-BR")).ptBR
            : ((await import(`@dougbot/i18n/locales/${code}.json`)).default as LocaleStrings);
      const merged = withMobileKeys(
        { [code]: { translation: fillPluralGaps(code, shared) } },
        { [code]: featureAsync },
      )[code];
      const translation = merged?.translation as Record<string, unknown> | undefined;
      expect(translation).toBeDefined();
      expect(Object.keys(translation ?? {}).length).toBeGreaterThan(20);
      expect(Object.keys((translation?.mobile as Record<string, unknown>) ?? {}).length).toBeGreaterThan(10);
    }
  });
});
