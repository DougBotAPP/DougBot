import { afterEach, expect, test } from "bun:test";
import { brandTree, setClientProductName } from "@dougbot/i18n/brand";
import { loadStrings } from "@dougbot/i18n/load";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { fillPluralGaps } from "@dougbot/i18n/plurals";
import { DESKTOP_STRINGS, desktopStrings, deviceName, loadDesktopI18n, switchDesktopLocale } from "../src/i18n";
import { loadDesktopStrings } from "../src/i18n/desktop-strings-lazy";

afterEach(() => setClientProductName(null));

// bbb160c0f3. A helper window may start before the client configuration arrives.
test("every lazy desktop language follows changes of the client name", async () => {
  for (const name of [null, "First", "Second $&", null]) {
    setClientProductName(name);
    for (const code of LOCALE_CODES) {
      const current = await loadDesktopStrings(code);
      expect(current).toEqual(brandTree(fillPluralGaps(code, DESKTOP_STRINGS[code])));
      expect(await loadDesktopStrings(code)).toBe(current);
    }
  }
});

// c1e865e146. Each window's pending selection is its own, even when another window requests the same language.
test("overlapping desktop language downloads honor each window's last choice", async () => {
  for (const [first, last] of [
    ["ja", "de"],
    ["de", "ja"],
  ] as const) {
    const a = await loadDesktopI18n("en", "windows", { webStrings: false });
    const b = await loadDesktopI18n("en", "mac", { webStrings: false });
    const installed: string[] = [];
    a.store.on("added", (code) => installed.push(code));
    await Promise.all([
      switchDesktopLocale(a, last, "windows", { webStrings: false }),
      switchDesktopLocale(a, last, "windows", { webStrings: false }),
      switchDesktopLocale(a, first, "windows", { webStrings: false }),
      switchDesktopLocale(b, last, "mac", { webStrings: false }),
    ]);
    expect(installed.sort()).toEqual([first, last].sort());
    expect([a.language, b.language]).toEqual([first, last]);
  }
});

test("each desktop sync lookup uses the current brand and keeps the device from the active language", async () => {
  for (const name of ["Café $&", "Store", null]) {
    setClientProductName(name);
    for (const code of LOCALE_CODES) {
      const current = await loadDesktopStrings(code);
      expect(desktopStrings(code).server.eraseTitle).toBe((current.server as { eraseTitle: string }).eraseTitle);
      for (const platform of ["linux", "mac", "windows"] as const)
        expect(deviceName(code, platform)).toBe(desktopStrings(code).device[platform]);
    }
  }
});

test("965e16d216 bec3c0f26e: every program switch keeps its identity and a translated description", async () => {
  for (const code of LOCALE_CODES) {
    const tools = (await loadDesktopStrings(code)).tools as Record<string, string>;
    for (const [key, name] of Object.entries({
      cursor: "Cursor",
      opencode: "OpenCode",
      grok: "Grok Build",
      antigravity: "Antigravity CLI",
    })) {
      expect(tools[`${key}Name`]).toBe(name);
      const desc = tools[`${key}Desc`] ?? "";
      expect(desc).toContain(key === "antigravity" ? "Gemini" : (name.split(" ")[0] ?? ""));
      if (code !== "en") expect(desc).not.toBe((desktopStrings("en").tools as Record<string, string>)[`${key}Desc`]);
    }
  }
});

test("2ca70f9f60: every erase warning distinguishes the backup path, agent files, browser and sign-ins on the device", async () => {
  for (const code of LOCALE_CODES) {
    const body = desktopStrings(code).server.eraseBody;
    for (const marker of ["{{path}}", "{{device}}", "~/dougbot"]) expect(body.split(marker)).toHaveLength(2);
    expect(body).toMatch(/browser|navegador|navigateur|tarayıcı|przeglądark|браузер|ブラウザ|브라우저|浏览器/i);
    expect(body).toMatch(
      /sign-ins|login|inicios de sesión|connexions|anmeldungen|accessi|aanmeldingen|oturum|logowania|входы|サインイン|로그인|登录/i,
    );
  }
});

test("a language already loaded for a helper window can acquire shared strings when requested", async () => {
  for (const code of ["de", "en", "pt-BR"] as const) {
    const instance = await loadDesktopI18n(code, "mac", { webStrings: false });
    expect(instance.getResource(code, "translation", "app.tabTitle")).toBeUndefined();
    await switchDesktopLocale(instance, code, "mac");
    for (const language of [code, "en"] as const) {
      expect(instance.getResource(language, "translation", "app.tabTitle")).toBe(
        ((await loadStrings[language]()).app as Record<string, string>).tabTitle,
      );
    }
  }
});

test("the English fallback and the active desktop language agree when a product name arrives during download", async () => {
  const read = loadStrings.de;
  try {
    for (const first of ["Initial", null]) {
      setClientProductName(first);
      const release = Promise.withResolvers<void>();
      loadStrings.de = async () => {
        await release.promise;
        return read();
      };
      const pending = loadDesktopI18n("de", "linux");
      await Promise.all([loadStrings.en(), loadDesktopStrings("en"), loadDesktopStrings("de")]);
      await Bun.sleep(0);
      setClientProductName("Current");
      release.resolve();
      const instance = await pending;
      for (const lang of ["en", "de"] as const) {
        for (const path of ["app.tabTitle", "desktop.server.eraseTitle"])
          expect(instance.getResource(lang, "translation", path)).toContain("Current");
      }
    }
  } finally {
    loadStrings.de = read;
  }
});

// 12e53f9a3f. Every settings breadcrumb must stay together at any line width.
test("settings paths are nonbreaking throughout each loaded desktop catalog", async () => {
  for (const code of LOCALE_CODES) {
    const read = await loadDesktopStrings(code);
    const paths = JSON.stringify(read).match(/.›./gu) ?? [];
    expect(paths.length, code).toBeGreaterThan(0);
    expect([...new Set(paths)], code).toEqual(["\u00a0›\u00a0"]);
  }
});

// 81fcfdfd64. The button opens the destination, the adjacent copy need not repeat the path.
test("expired pairing links offer direct actions without a breadcrumb", () => {
  for (const code of LOCALE_CODES) {
    const { pair, here } = desktopStrings(code);
    for (const label of [pair.addFolders, pair.openDevices, pair.expired, here.fail.retry]) {
      expect(label.trim().length, code).toBeGreaterThan(0);
      expect(label, code).not.toContain("›");
    }
    expect(new Set([pair.addFolders, pair.openDevices, pair.expired]).size, code).toBe(3);
  }
});
