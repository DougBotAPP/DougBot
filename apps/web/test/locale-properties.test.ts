import { afterEach, expect, test } from "bun:test";
import { brandName, setClientProductName } from "@dougbot/i18n/brand";
import { loadRestStrings, loadStrings } from "@dougbot/i18n/load";
import { setupDom } from "@dougbot/ui/testing/dom";
import {
  chooseLocale,
  ensureFullLocale,
  loadI18n,
  loadLocale,
  readLocaleState,
  rebrandLoaded,
  setLocale,
  translateTabTitle,
} from "../src/i18n";

setupDom();
afterEach(() => setClientProductName(null));

// 0268d5a5c9, 62167d8269, 8a98628d2a. A switch may happen before or after a deferred download.
test("renaming and clearing a client reaches each loaded language, including the tab title", async () => {
  for (const code of ["en", "pt-BR"] as const) {
    for (const first of [null, "First"]) {
      setClientProductName(first);
      const instance = await loadI18n(code);
      const other = await loadI18n(code);
      const before = JSON.stringify(other.store.data);
      const initial = instance.t("app.tabTitle");
      const stop = translateTabTitle(instance);
      document.title = `(3) ${initial}`;
      for (const next of ["Café Sol $&", "DougBot Padaria", "Casa DougBot", null]) {
        setClientProductName(next);
        rebrandLoaded(instance);
        await ensureFullLocale(instance, code);
        await loadLocale("de", instance);
        expect(document.title).toStartWith(`(3) ${brandName()} · `);
        for (const language of [code, "de"] as const) {
          expect(instance.getResourceBundle(language, "translation")).toEqual(await loadStrings[language]());
        }
        expect(JSON.stringify(other.store.data)).toBe(before);
      }
      stop();
    }
  }
}, 30_000);

// 2ef06e311f, bedd4dffca. Two windows cannot cancel each other's downloads.
test("the last pick wins independently for every order of two windows' downloads", async () => {
  const saved = { ...loadStrings };
  try {
    for (const reversed of [true, false]) {
      const a = await loadI18n("en"),
        b = await loadI18n("en");
      const de = Promise.withResolvers<{ title: string }>(),
        fr = Promise.withResolvers<{ title: string }>();
      loadStrings.de = () => de.promise;
      loadStrings.fr = () => fr.promise;
      setLocale("de", a);
      setLocale("fr", b);
      setLocale("fr", a);
      setLocale("de", a);
      for (const pending of reversed ? [fr, de] : [de, fr]) {
        pending.resolve({ title: "Title" });
        await Bun.sleep(0);
      }
      expect([a.language, b.language]).toEqual(["de", "fr"]);
    }
  } finally {
    Object.assign(loadStrings, saved);
  }
});

// 6e2d42fb1b. A product name change leaves the Turkish conversation term in the default title.
test("the Turkish title keeps the word sohbet across product names", async () => {
  const instance = await loadI18n("tr");
  for (const name of ["First", "Cafe $&", null]) {
    setClientProductName(name);
    rebrandLoaded(instance);
    const title = instance.t("app.tabTitle");
    expect(title).toStartWith(`${brandName()} · `);
    expect(title).toContain("sohbet");
  }
});

// bedd4dffca. A partial initial language and an absent language need different downloads.
test("parallel navigation installs each complete language exactly once, in either boot order", async () => {
  for (const [first, other] of [
    ["en", "pt-BR"],
    ["pt-BR", "en"],
  ] as const) {
    const instance = await loadI18n(first);
    const added: string[] = [];
    instance.store.on("added", (code) => added.push(code));
    await ensureFullLocale(instance, other);
    for (const code of [first, other, "fr"] as const) {
      await Promise.all(Array.from({ length: 8 }, () => loadLocale(code, instance)));
      expect(instance.getResourceBundle(code, "translation")).toEqual(await loadStrings[code]());
      expect(added.filter((c) => c === code)).toHaveLength(1);
    }
    expect(instance.language).toBe(first);
  }
});

test("a failed batch shares its retry and allows a subsequent successful load", async () => {
  const real = loadStrings.de;
  try {
    for (const n of [1, 2, 12]) {
      const instance = await loadI18n("en");
      let calls = 0;
      loadStrings.de = async () => {
        if (++calls <= 2) throw new Error("offline");
        return real();
      };
      const batch = () => Promise.allSettled(Array.from({ length: n }, () => loadLocale("de", instance)));
      expect((await batch()).every((r) => r.status === "rejected")).toBe(true);
      expect(calls).toBe(2);
      expect((await batch()).every((r) => r.status === "fulfilled")).toBe(true);
      expect(calls).toBe(3);
      expect(instance.getResourceBundle("de", "translation")).toEqual(await real());
    }
  } finally {
    loadStrings.de = real;
  }
});

test("failed deferred imports keep boot strings usable and redraw only a still-visible missing key", async () => {
  for (const code of ["en", "pt-BR"] as const) {
    const real = loadRestStrings[code];
    if (!real) throw new Error(`expected split language ${code}`);
    try {
      for (const mode of ["missing", "idle", "away"]) {
        const instance = await loadI18n(code);
        const title = instance.t("app.tabTitle");
        let attempts = 0;
        loadRestStrings[code] = async () => {
          if (++attempts <= 2) throw new Error("offline");
          return real();
        };
        await loadLocale(code, instance);
        expect(instance.t("app.tabTitle")).toBe(title);
        expect(attempts).toBe(2);
        await loadLocale("de", instance);
        const events: string[] = [];
        instance.on("languageChanged", (lang) => events.push(lang));
        if (mode !== "idle") instance.t("ronda.sectors.mail");
        const done = ensureFullLocale(instance, code);
        if (mode === "away") setLocale("de", instance);
        await done;
        expect(attempts).toBe(3);
        expect(events).toEqual(mode === "missing" ? [code] : mode === "away" ? ["de"] : []);
        expect(instance.getResourceBundle(code, "translation")).toEqual(await loadStrings[code]());
      }
    } finally {
      loadRestStrings[code] = real;
    }
  }
});

// 1819aba020. Local storage survives a restart even if the request never completes.
test("pending language is cleared only by acknowledgement of the current selection", async () => {
  const instance = await loadI18n("fr");
  try {
    for (const first of ["en", "auto", "pt-BR"] as const)
      for (const last of ["auto", "de", first] as const)
        for (const rejected of [false, true]) {
          localStorage.clear();
          const early = Promise.withResolvers<void>();
          const late = Promise.withResolvers<void>();
          const calls: string[] = [];
          const send = ({ locale, auto }: { locale: string; auto: boolean }) => {
            calls.push(auto ? "auto" : locale);
            return calls.length === 1 ? early.promise : late.promise;
          };
          chooseLocale(first, instance, true, send);
          expect(readLocaleState()).toEqual({ stored: first, pending: true });
          chooseLocale("it", instance, true, send);
          chooseLocale(last, instance, true, send);
          expect(readLocaleState()).toEqual({ stored: last, pending: true });
          expect(calls).toEqual([first]);
          if (rejected) early.reject(Error("offline"));
          else early.resolve();
          await Bun.sleep(0);
          expect(calls).toEqual([first, last]);
          expect(readLocaleState()).toEqual({ stored: last, pending: true });
          if (rejected) late.reject(Error("offline"));
          else late.resolve();
          await Bun.sleep(0);
          expect(readLocaleState()).toEqual({ stored: last, pending: rejected });
        }
  } finally {
    localStorage.clear();
  }
});
