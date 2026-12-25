import { expect, test } from "bun:test";
import i18next from "i18next";
import { resources, STRINGS, serverText } from "../src";
import { LOCALE_CODES } from "../src/locale";
import { flatten } from "./check-locale";

// 5345483845, 918ae3fbde. Use the actual catalogs, including keys with an explicit zero and generated plural forms.
test("every plural on the server uses the same count form and number as the app", async () => {
  const instance = i18next.createInstance();
  await instance.init({ fallbackLng: "en", resources, interpolation: { escapeValue: false }, initAsync: false });
  for (const lng of LOCALE_CODES) {
    const plurals = flatten(STRINGS[lng]).filter(([key]) => key.endsWith("_other"));
    expect(plurals.length).toBeGreaterThan(0);
    // Zero, a fraction and a grouped number, plus one count for each other plural form the language has.
    const rules = new Intl.PluralRules(lng);
    const forms = new Map([1, 2, 5, 11, 21, 22, 101].map((n) => [rules.select(n), n]));
    for (const [key] of plurals)
      for (const count of [0, 0.5, 1_000_000, ...forms.values()]) {
        const base = key.slice(0, -"_other".length);
        // The server fills plain variables. Other values and nested calls stay in the template.
        const client = instance.t(base, { lng, count, nest: false });
        expect(serverText(lng, base, { count: String(count) }), `${lng} ${base} × ${count}`).toBe(client);
      }
  }
}, 30_000);
