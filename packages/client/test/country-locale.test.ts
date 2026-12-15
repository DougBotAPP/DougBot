import { expect, test } from "bun:test";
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
