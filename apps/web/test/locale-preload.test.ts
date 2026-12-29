import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { loadStrings } from "@dougbot/i18n/load";
import { type AppLocale, LOCALE_CODES } from "@dougbot/i18n/locale";
import { loadI18n, savedLocale } from "../src/i18n";
import { LOCALE_FILES, localeOfModule, preloadLocale } from "../vite-locale-preload";

const INDEX = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
const FILES = Object.fromEntries(LOCALE_CODES.map((code) => [code, `/assets/${code}-x1.js`]));

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

test("the IP suggestion survives Google, with manual choices taking priority", () => {
  sessionStorage.setItem("dougbot.session.language", "es");
  expect(savedLocale(["en"], "")).toBe("es");
  expect(savedLocale(["en"], "agentes_locale=pt-BR")).toBe("pt-BR");
  localStorage.setItem("agentes.locale", "ja");
  expect(savedLocale(["en"], "")).toBe("ja");
});

type Browser = { stored?: string; cookie?: string; languages: string[]; suggestion?: string; blocked?: boolean };

/** The page as its inline scripts leave it, run against this browser, the build's map filled in. */
function booted(env: Browser) {
  const doc = new DOMParser().parseFromString(INDEX.replace(LOCALE_FILES, JSON.stringify(FILES)), "text/html");
  Object.defineProperty(doc, "cookie", { value: env.cookie ?? "" });
  const globals = {
    window: {},
    document: doc,
    location: { href: "https://app.agentes.chat/", reload: () => {} },
    navigator: { languages: env.languages, language: env.languages[0] },
    localStorage: { getItem: (key: string) => (key === "agentes.locale" ? (env.stored ?? null) : null) },
    sessionStorage: {
      getItem: (key: string) => {
        if (env.blocked) throw new Error("storage disabled");
        return key === "dougbot.session.language" ? (env.suggestion ?? null) : null;
      },
      setItem: () => {},
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
  };
  for (const script of doc.querySelectorAll("script:not([src])"))
    new Function(...Object.keys(globals), script.textContent ?? "")(...Object.values(globals));
  return doc;
}

/** What the app starts in, for the same browser. */
function started(env: Browser) {
  if (env.suggestion && !env.blocked) sessionStorage.setItem("dougbot.session.language", env.suggestion);
  else sessionStorage.clear();
  if (env.stored) localStorage.setItem("agentes.locale", env.stored);
  else localStorage.removeItem("agentes.locale");
  return savedLocale(env.languages, env.cookie ?? "");
}

describe("the language file loads with the app (#1)", () => {
  // 09acd59053, 2ef06e311f, 68add6e907, 671606a699. Include a Google round-trip and inaccessible storage.
  test("the page language and the only preload agree with the app for every language and preference source", () => {
    const exhaust = (env: Browser, expected: AppLocale) => {
      const doc = booted(env);
      const urls = [...doc.querySelectorAll('link[rel="modulepreload"]')].map((link) => link.getAttribute("href"));
      expect({ env, lang: doc.documentElement.lang, urls, start: started(env) }).toEqual({
        env,
        lang: expected,
        urls: [FILES[expected] ?? null],
        start: expected,
      });
    };
    for (const code of LOCALE_CODES) {
      const languages = [code === "fr" ? "ja" : "fr"];
      const cookie = "theme=dark; agentes_locale=de";
      exhaust({ languages, suggestion: code }, code);
      exhaust({ languages, stored: "auto", cookie, suggestion: code }, code);
      exhaust({ languages, stored: code, cookie, suggestion: "it" }, code);
      exhaust({ languages, cookie: `agentes_locale=${code}`, suggestion: "it" }, code);
      exhaust({ languages, suggestion: code, cookie: "agentes_locale=de!" }, code);
      exhaust({ languages: ["xx", ` ${code.toUpperCase()}_XX `], stored: "klingon", suggestion: "unknown" }, code);
    }
    exhaust({ languages: ["ja-JP"], stored: "auto", cookie: "agentes_locale=fr", blocked: true }, "ja");
    exhaust({ languages: ["pt-PT"] }, "pt-BR");
    exhaust({ languages: ["en-GB"] }, "en");
    exhaust({ languages: ["zh-TW"] }, "zh-Hans");
    exhaust({ languages: ["in"] }, "id");
    exhaust({ languages: ["xx", "ko-KR"] }, "ko");
    exhaust({ languages: [] }, "en");
  });

  test("in development there is no map: nothing is preloaded, and the page's boot fallback is untouched", () => {
    const doc = new DOMParser().parseFromString(INDEX, "text/html");
    expect(INDEX).toContain(LOCALE_FILES);
    expect(doc.querySelector('link[rel="modulepreload"]')).toBeNull();
  });

  test("the build gives index.html each language's own file, the bundle's chunk made from it", () => {
    expect(localeOfModule("/srv/app/packages/i18n/src/pt-BR.ts")).toBe("pt-BR");
    expect(localeOfModule("/srv/app/packages/i18n/src/en.ts")).toBe("en");
    expect(localeOfModule("/srv/app/packages/i18n/src/locales/zh-Hans.json")).toBe("zh-Hans");
    expect(localeOfModule("/srv/app/packages/i18n/src/locales/de.source.json")).toBeNull();
    expect(localeOfModule("/srv/app/packages/i18n/src/plurals.ts")).toBeNull();
    const plugin = preloadLocale();
    (plugin.configResolved as unknown as (config: { base: string }) => void)({ base: "/" });
    const chunk = (fileName: string, facadeModuleId: string | null) => ({ type: "chunk", fileName, facadeModuleId });
    const bundle = {
      a: chunk("assets/pt-BR-a1.js", "/srv/app/packages/i18n/src/pt-BR.ts"),
      b: chunk("assets/en-b2.js", "/srv/app/packages/i18n/src/en.ts"),
      c: chunk("assets/de-c3.js", "/srv/app/packages/i18n/src/locales/de.json"),
      d: chunk("assets/index-d4.js", "/srv/app/apps/web/index.html"),
      e: chunk("assets/vendor-e5.js", null),
      f: { type: "asset", fileName: "assets/index-f6.css" },
    };
    const hook = plugin.transformIndexHtml as unknown as {
      handler: (html: string, ctx: { bundle: typeof bundle }) => string;
    };
    expect(hook.handler(`<script>const f = (${LOCALE_FILES})[x];</script>`, { bundle })).toBe(
      '<script>const f = ({"pt-BR":"/assets/pt-BR-a1.js","en":"/assets/en-b2.js","de":"/assets/de-c3.js"})[x];</script>',
    );
  });

  test("a ready language downloads alone, no English beside it", async () => {
    const fetched: AppLocale[] = [];
    const real = { ...loadStrings };
    for (const code of LOCALE_CODES)
      loadStrings[code] = () => {
        fetched.push(code);
        return real[code]();
      };
    try {
      const i18n = await loadI18n("pt-BR");
      expect(fetched).toEqual(["pt-BR"]);
      expect(i18n.t("common.close")).toBe("Fechar");
    } finally {
      Object.assign(loadStrings, real);
    }
  });
});
