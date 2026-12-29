import { expect, test } from "bun:test";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { lazyLocales } from "@dougbot/i18n/sync";
import type { featureKeysEn } from "../src/features/i18n/keys.en";
import { FEATURES, loadFeatureLocale } from "../src/features/i18n/locales";
import { mobileEn } from "../src/i18n/keys.en";
import { loadMobileLocale, MOBILE, withMobileKeys } from "../src/i18n/merge";

// 83363d7ba8, 7c260d66f5. Every supported phone language has independent lazy feature and base catalogs.
test("enumerating languages parses nothing, then each getter parses exactly once", () => {
  for (const first of LOCALE_CODES) {
    const reads: string[] = [];
    const locales = lazyLocales(
      Object.fromEntries(
        LOCALE_CODES.map((code) => [
          code,
          () => {
            reads.push(code);
            return { code };
          },
        ]),
      ) as Parameters<typeof lazyLocales>[0],
    );
    expect(Object.keys(locales)).toEqual(LOCALE_CODES);
    expect(reads).toEqual([]);
    for (const code of [first, ...LOCALE_CODES]) {
      expect(locales[code].code).toBe(code);
      expect(locales[code]).toBe(locales[code]);
      expect(FEATURES[code]).toBe(loadFeatureLocale(code));
      expect(MOBILE[code]).toBe(loadMobileLocale(code));
    }
    expect(reads).toEqual([...new Set([first, ...LOCALE_CODES])]);
  }
});

test("96162fba12: all fold controls survive merging the phone's base and feature strings", () => {
  for (const code of LOCALE_CODES) {
    const data = withMobileKeys({ [code]: { translation: {}, other: { key: "text" } } }, { [code]: FEATURES[code] })[
      code
    ];
    for (const ns of ["translation", "other"]) {
      const { fold } = data[ns].mobile as typeof mobileEn;
      expect(Object.keys(fold).sort()).toEqual(Object.keys(mobileEn.fold).sort());
      expect(fold.many.split("{{total}}")).toHaveLength(2);
      expect(fold.one).not.toContain("{{total}}");
      for (const value of Object.values(fold)) expect(value.trim().length).toBeGreaterThan(0);
    }
  }
});

test("afd9140bd1: both phone voice notices give the two full settings paths in the source languages", () => {
  for (const code of ["en", "pt-BR"] as const) {
    const words = FEATURES[code] as typeof featureKeysEn;
    const segments = words.vidro.chat.voiceOffOwner.split("\u00a0›\u00a0");
    expect(segments).toHaveLength(5);
    expect(segments[1]).toBe(code === "en" ? "AI and plan" : "IA e plano");
    expect(segments[3]).toBe(code === "en" ? "General" : "Geral");
    for (const part of [segments[2], segments[4]]) expect(part).toStartWith(code === "en" ? "Voice" : "Voz");
  }
});

test("a phone namespace retains every own key, even a name shared with Object.prototype", () => {
  for (const key of Object.getOwnPropertyNames(Object.prototype)) {
    const words = withMobileKeys({ [key]: { [key]: { name: "person" } } });
    expect(Object.hasOwn(words, key)).toBe(true);
    expect(Object.hasOwn(words[key], key)).toBe(true);
    expect(words[key][key].name).toBe("person");
  }
});

test("every phone bundle uses the same current product name for shared and mobile keys", async () => {
  const { setClientProductName } = await import("@dougbot/i18n/brand");
  const { loadStrings } = await import("@dougbot/i18n/load");
  const { phoneBundles } = await import("../src/i18n/merge");
  try {
    for (const name of ["Café Sol", "Shop $&", null]) {
      setClientProductName(name);
      for (const code of LOCALE_CODES) {
        const current = phoneBundles[code];
        expect(phoneBundles[code]).toBe(current);
        const { mobile, ...shared } = current.translation;
        expect(shared).toEqual(await loadStrings[code]());
        expect(mobile).toEqual(
          withMobileKeys({ [code]: { translation: {} } }, { [code]: FEATURES[code] })[code].translation.mobile,
        );
      }
    }
  } finally {
    setClientProductName(null);
  }
}, 30000);

test("the default brand can use all three shipped phone catalogs without a rename pass", async () => {
  const { brandTree, setClientProductName, brandName, BRAND_NAME } = await import("@dougbot/i18n/brand");
  const { loadRawLocale } = await import("@dougbot/i18n/sync");
  const before = brandName();
  try {
    setClientProductName(BRAND_NAME);
    for (const code of LOCALE_CODES)
      for (const tree of [loadRawLocale(code), MOBILE[code], FEATURES[code]]) expect(brandTree(tree)).toBe(tree);
  } finally {
    setClientProductName(before);
  }
});

// d9600735b1. The cable step names the actual host, then the guide repeats the system checkbox verbatim.
test("the Android guide uses the selected host and the same confirmation as the prompt", () => {
  const guide = (FEATURES["pt-BR"] as typeof featureKeysEn).devices.android;
  expect(guide.title).toBe("Liberar para os agentes");
  for (const host of ["Mac", "PC de Ana", "Café $&", "東京"]) {
    expect(guide.step3.replace("{{host}}", () => host)).toBe(`Conecte o cabo no ${host}`);
  }
  expect(guide.step4Text).toBe(`Antes, marque ${guide.prompt.always}.`);
  expect(guide.prompt.a11y).toContain(guide.prompt.always);
});

// 81fcfdfd64. The retry button replaces the navigation instructions.
test("connector errors tell who failed and leave retrying to a separate action", () => {
  for (const code of LOCALE_CODES) {
    const { noTools, readAgain } = (FEATURES[code] as typeof featureKeysEn).connectors;
    expect(noTools.split("{{name}}"), code).toHaveLength(2);
    expect(noTools, code).not.toMatch(/›|, in Tools\.|, em Ferramentas\./);
    expect(readAgain.trim().length, code).toBeGreaterThan(0);
  }
});
