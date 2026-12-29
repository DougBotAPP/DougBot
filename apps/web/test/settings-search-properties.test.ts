import { expect, test } from "bun:test";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { type SettingsPlace, settingsSearch, settingsTerms } from "../src/pages/settings-index";
import { createI18n } from "./i18n";

function place(key: string, title: string, terms = "", path = ""): SettingsPlace {
  return { key, title, terms, path, icon: "person", section: "account" };
}

test("all ways three words can occur in titles, synonyms and paths preserve rank and navigation order", () => {
  const words = ["alpha", "beta", "gamma"];
  const entries = Array.from({ length: 512 }, (_, mask) => {
    const field = (bit: number) => words.filter((_, i) => mask & (bit << (3 * i))).join(" ");
    return place(String(mask), field(1), field(2), field(4));
  });
  const expected = (entry: SettingsPlace) => {
    const own = [entry.title, entry.terms].join(" ");
    const all = [own, entry.path].join(" ");
    if (words.some((w) => !all.includes(w)) || !own.trim()) return -1;
    if (entry.title === words.join(" ")) return 0;
    if (entry.title) return 2;
    return words.every((w) => own.includes(w)) ? 3 : 4;
  };
  for (const list of [entries, entries.toReversed()]) {
    const search = settingsSearch(list);
    const matches = list.filter((p) => expected(p) >= 0);
    expect(search("ALPHA beta gamma")).toEqual(matches.toSorted((a, b) => expected(a) - expected(b)));
    // No title begins with the shuffled query. All title-only matches now belong to rank 1.
    const rank = (p: SettingsPlace) => expected(p) || 1;
    expect(search("beta alpha gamma beta")).toEqual(matches.toSorted((a, b) => rank(a) - rank(b)));
    expect(search("alpha beta gamma missing")).toEqual([]);
  }
});

test("folded prefix, interior script matches and punctuation preserve word boundaries", () => {
  for (const separator of [" ", "...", "\n", "—", "👩‍💻", "/", "_"]) {
    const a = place("a", `Café${separator}AZUL`);
    const b = place("b", "Cafeteria", "azul");
    const c = place("c", "Azul", "", "Cafe");
    const d = place("d", "Outro", "Azul", "Cafe");
    const search = settingsSearch([d, c, b, a]);
    expect(search("cafe\u0301 az")).toEqual([a, c, b, d]);
    expect(search(`fe${separator}az`)).toEqual([]);
    expect(search("cafeaz")).toEqual([]);
    expect(search(separator)).toEqual([]);
    for (const text of ["中文", "かな", "カナ", "ภาษา"]) {
      const row = place(text, `X${text}Y`);
      expect(settingsSearch([row])(text)).toEqual([row]);
      expect(settingsSearch([place(text, `X${separator}${text}`)])(`X${text}`)).toEqual([]);
    }
  }
});

test("extending the query can bring back a row hidden by a word boundary or a Greek final sigma", () => {
  for (const [title, shorter, longer] of [
    ["max中", "x", "x中"],
    ["ΟΣΑ", "ΟΣ", "ΟΣΑ"],
  ] as const) {
    const row = place(title, title);
    const search = settingsSearch([row]);
    expect(search(shorter)).toEqual([]);
    expect(search(longer)).toEqual([row]);
  }
});

test("search synonyms match translated terms in every language and when only English has loaded", () => {
  for (const code of LOCALE_CODES) {
    const instance = createI18n(code);
    const terms = settingsTerms(instance);
    const translated: unknown = instance.t("settingsFinder.terms", { returnObjects: true });
    expect(translated).toEqual(terms);
    for (const words of Object.values(terms)) expect(typeof words).toBe("string");
  }
  const instance = createI18n("en");
  const fallback = settingsTerms(instance);
  // A clone has its own language without changing the catalog shared by other tests.
  const loading = instance.cloneInstance({ lng: "fr", forkResourceStore: true });
  loading.removeResourceBundle("fr", "translation");
  expect(settingsTerms(loading)).toEqual(fallback);
});
