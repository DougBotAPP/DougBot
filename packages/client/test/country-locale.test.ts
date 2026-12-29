import { expect, test } from "bun:test";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { countryLocale, locateLanguage } from "../src/lib/country-locale";

test("country defaults, multilingual countries and unknown locations", () => {
  expect(countryLocale("BR", "en")).toBe("pt-BR");
  expect(countryLocale("pt", "es")).toBe("pt-BR");
  expect(countryLocale("MX", "en")).toBe("es");
  expect(countryLocale("US", "pt-BR")).toBe("en");
  expect(countryLocale("JP", "pt-BR")).toBe("ja");
  expect(countryLocale("CA", "fr")).toBe("fr");
  expect(countryLocale("CH", "it")).toBe("it");
  expect(countryLocale("XX", "pl")).toBe("pl");
  expect(countryLocale("T1", "de")).toBe("de");
});

test("discovery is anonymous and only uses the country line", async () => {
  const calls: unknown[] = [];
  const probe = async (input: string, init: RequestInit) => {
    calls.push([input, init?.credentials, init?.referrerPolicy, init?.redirect]);
    return new Response("ip=192.0.2.1\nloc=BR\ntls=TLSv1.3", { headers: { "content-type": "text/plain" } });
  };
  expect(await locateLanguage("en", probe, true)).toBe("pt-BR");
  expect(calls).toEqual([["/cdn-cgi/trace", "omit", "no-referrer", "error"]]);
});

test("offline, HTML fallbacks and errors preserve the device language", async () => {
  for (const response of [
    new Response("loc=FR", { status: 503 }),
    new Response("loc=FR", { headers: { "content-type": "text/html" } }),
    null,
  ]) {
    const probe = async () => {
      if (!response) throw new Error("offline");
      return response;
    };
    expect(await locateLanguage("pt-BR", probe)).toBe("pt-BR");
  }
});

test("country lookup is independent of case and device except for multilingual exceptions and unknown codes", () => {
  const codes = Array.from({ length: 676 }, (_, i) => String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26)));
  for (const code of codes) {
    const base = countryLocale(code, "en");
    const unknown = base === "en" && countryLocale(code, "ja") === "ja";
    for (const language of LOCALE_CODES) {
      const local =
        (code === "CA" && language === "fr") ||
        (code === "BE" && ["fr", "de"].includes(language)) ||
        (code === "CH" && ["fr", "it"].includes(language));
      const expected = unknown || local ? language : base;
      expect(countryLocale(code, language)).toBe(expected);
      expect(countryLocale(`  ${code.toLowerCase()}\t`, language)).toBe(expected);
    }
  }
});
