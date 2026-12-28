import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { loadStrings } from "@dougbot/i18n/load";
import {
  copyBackupOut,
  READY_POLL_MS,
  readUnixSystemName,
  readyPollDelay,
  resetLocalServer,
} from "../electron/main/local-server";
import { createDesktopI18n } from "../src/i18n";
import { desktopEn } from "../src/i18n/keys.en";
import { desktopPtBR } from "../src/i18n/keys.pt-BR";
import { loadDesktopI18n, switchDesktopLocale } from "../src/i18n/runtime";

const ROOT = join(import.meta.dir, "..");
const readSrc = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("desktop build minification, JSON.parse locales, compile cache and cover spellcheck", () => {
  test("electron.vite.config.ts enables minification on all targets and JSON.parse locale emission", () => {
    const config = readSrc("electron.vite.config.ts");
    // All three Electron build targets (main, preload, renderer) must opt out of electron-vite's minify: false default.
    expect(config.match(/\bminify:\s*true\b/g)).toHaveLength(3);
    expect(config).toContain("json: { namedExports: false, stringify: true }");
    expect(config).toContain("stringifyLocaleModules()");
  });

  test("built renderer locale chunks emit JSON.parse and match desktopEn/desktopPtBR exactly when out/ is present", () => {
    const assetsDir = join(ROOT, "out", "renderer", "assets");
    if (!existsSync(assetsDir)) return;
    const files = readdirSync(assetsDir);
    const evalDefaultExport = (pattern: RegExp) => {
      const matches = files
        .filter((f) => pattern.test(f))
        .map((f) => ({ f, size: readFileSync(join(assetsDir, f)).length }))
        .sort((a, b) => b.size - a.size);
      const chosen = matches[0];
      expect(chosen).toBeDefined();
      if (!chosen) return undefined;
      const code = readFileSync(join(assetsDir, chosen.f), "utf8");
      expect(code).toContain("JSON.parse(");
      const stripped = code
        .replace(/export\s*\{\s*(\w+)\s+as\s+\w+\s*\}\s*;?\s*$/, "globalThis.__exported = $1;")
        .replace(/export\s+default\s+/, "globalThis.__exported = ");
      const ctx: { __exported?: unknown } = {};
      runInNewContext(stripped, ctx);
      return ctx.__exported;
    };

    expect(evalDefaultExport(/^keys\.en-.*\.js$/)).toEqual(desktopEn);
    expect(evalDefaultExport(/^keys\.pt-BR-.*\.js$/)).toEqual(desktopPtBR);
    const esChunk = files
      .filter((f) => /^es-.*\.js$/.test(f))
      .map((f) => ({ f, text: readFileSync(join(assetsDir, f), "utf8") }))
      .sort((a, b) => b.text.length - a.text.length)[0];
    expect(esChunk?.text).toContain("JSON.parse(");
  });

  test("start.ts enables persistent V8 compile cache safely before loading index", () => {
    const src = readSrc("electron/main/start.ts");
    const lockIdx = src.indexOf("app.requestSingleInstanceLock()");
    const cacheIdx = src.indexOf("enableCompileCache?.(");
    const importIdx = src.indexOf('await import("./index")');
    expect(lockIdx).toBeGreaterThan(-1);
    expect(cacheIdx).toBeGreaterThan(lockIdx);
    expect(importIdx).toBeGreaterThan(cacheIdx);
    // Wrapped in try/catch so older runtimes or read-only directories never block boot.
    const between = src.slice(lockIdx, importIdx);
    expect(between).toMatch(/try\s*\{[\s\S]*enableCompileCache\?\.\([\s\S]*\}\s*catch/);
    expect(between).toContain("NODE_COMPILE_CACHE");
  });

  test("cover.ts disables Chromium spellchecker dictionary init on the non-editable cover overlay", () => {
    const src = readSrc("electron/main/cover.ts");
    const makeView = src.slice(src.indexOf("private makeView()"), src.indexOf("private closeView()"));
    expect(makeView).toContain("spellcheck: false");
    expect(makeView).toContain("sandbox: true");
    expect(makeView).toContain("contextIsolation: true");
    expect(makeView).toContain("nodeIntegration: false");
    expect(makeView).toContain("webSecurity: true");
  });
});

describe("desktop single-locale i18n boot", () => {
  test("ready non-English locale boots without loading English while resolving all keys identically", async () => {
    const origEn = loadStrings.en;
    const origPt = loadStrings["pt-BR"];
    let enCalls = 0;
    let ptCalls = 0;
    loadStrings.en = async () => {
      enCalls += 1;
      return origEn();
    };
    loadStrings["pt-BR"] = async () => {
      ptCalls += 1;
      return origPt();
    };
    try {
      const i18n = await loadDesktopI18n("pt-BR", "mac");
      expect(enCalls).toBe(0);
      expect(ptCalls).toBe(1);
      expect(Object.keys(i18n.store.data)).toEqual(["pt-BR"]);

      const reference = createDesktopI18n("pt-BR", "mac");
      const cases: Array<[string, Record<string, unknown> | undefined]> = [
        ["desktop.tray.calmBody", undefined],
        ["desktop.place.goHere", undefined],
        ["desktop.orgCount", { count: 1 }],
        ["desktop.orgCount", { count: 3 }],
        ["common.close", undefined],
      ];
      for (const [key, opts] of cases) {
        expect(i18n.t(key, opts)).toBe(reference.t(key, opts));
      }

      // Notch/minimal windows with webStrings: false skip shared web bundles entirely.
      const notch = await loadDesktopI18n("pt-BR", "mac", { webStrings: false });
      expect(enCalls).toBe(0);
      expect(ptCalls).toBe(1);
      expect(Object.keys(notch.store.data)).toEqual(["pt-BR"]);
      expect(notch.t("desktop.tray.calmBody")).toBe("Os agentes usam este Mac quando precisam.");
    } finally {
      loadStrings.en = origEn;
      loadStrings["pt-BR"] = origPt;
    }
  });

  test("falls back to English on load failure and loads English on demand on missing key or switch", async () => {
    const origEn = loadStrings.en;
    const origPt = loadStrings["pt-BR"];
    let enCalls = 0;
    loadStrings.en = async () => {
      enCalls += 1;
      return origEn();
    };
    loadStrings["pt-BR"] = async () => {
      throw new Error("simulated network failure");
    };
    try {
      const fallback = await loadDesktopI18n("pt-BR", "linux");
      expect(fallback.language).toBe("en");
      expect(enCalls).toBe(1);
      expect(Object.keys(fallback.store.data)).toEqual(["en"]);
      expect(fallback.t("desktop.tray.now")).toBe("Now");

      // Restore pt-BR and test lazy English fallback when switching to en or hitting a missing key.
      loadStrings["pt-BR"] = origPt;
      enCalls = 0;
      const pt = await loadDesktopI18n("pt-BR", "windows");
      expect(enCalls).toBe(0);

      // Querying a nonexistent key lazily triggers English fallback once.
      const changed = new Promise<void>((resolve) => pt.once("languageChanged", () => resolve()));
      pt.t("desktop.__nonexistent_test_key__");
      await changed;
      expect(enCalls).toBe(1);
      expect(pt.hasResourceBundle("en", "translation")).toBe(true);

      // Switching explicitly to English works with updated device variable.
      const switched = new Promise<void>((resolve) => pt.once("languageChanged", () => resolve()));
      const prevDoc = globalThis.document;
      if (!prevDoc) {
        (globalThis as unknown as { document: { documentElement: { lang: string } } }).document = {
          documentElement: { lang: "" },
        };
      }
      try {
        switchDesktopLocale(pt, "en", "windows");
        await switched;
      } finally {
        if (!prevDoc) Reflect.deleteProperty(globalThis, "document");
      }
      expect(pt.language).toBe("en");
      expect(pt.t("desktop.tray.now")).toBe("Now");
    } finally {
      loadStrings.en = origEn;
      loadStrings["pt-BR"] = origPt;
    }
  });
});

describe("local-server async backup copy, adaptive readiness poll, and async Unix systemName", () => {
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dougbot-ls-perf-"));
  });

  afterEach(() => {
    resetLocalServer();
    rmSync(root, { recursive: true, force: true });
  });

  test("READY_POLL_MS uses adaptive backoff [40, 80, 150, 300] and clamps cleanly", () => {
    expect([...READY_POLL_MS]).toEqual([40, 80, 150, 300]);
    expect(readyPollDelay(-2)).toBe(40);
    expect(readyPollDelay(0)).toBe(40);
    expect(readyPollDelay(1)).toBe(80);
    expect(readyPollDelay(2)).toBe(150);
    expect(readyPollDelay(3)).toBe(300);
    expect(readyPollDelay(99)).toBe(300);

    const src = readSrc("electron/main/local-server.ts");
    const watchBody = src.slice(src.indexOf("async function watch("), src.indexOf("async function otherBuildFound("));
    expect(watchBody).toContain("readyPollDelay(");
    expect(watchBody).not.toContain("sleep(300)");
    expect(src).not.toContain("copyFileSync");
    expect(src).not.toContain("chmodSync");
  });

  test("copyBackupOut copies atomically off-thread, prunes older archives, and handles bad targets", async () => {
    const srcDir = join(root, "src");
    const dstDir = join(root, "copy-to");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(dstDir, { recursive: true });

    // Seed 2 existing DougBot backups, 1 legacy archive, and 1 unrelated file in copy-to.
    const existing = [
      ["dougbot-2026-12-25-030000.tar.gz", 100],
      ["dougbot-2026-12-26-030000.tar.gz", 200],
      ["agentes-2026-12-20-030000.tar.gz", 50],
      ["notes.tar.gz", 10],
    ] as const;
    for (const [name, at] of existing) {
      const p = join(dstDir, name);
      writeFileSync(p, name);
      utimesSync(p, at, at);
    }

    // Create a 16 MiB backup archive and verify copying keeps the event loop responsive.
    const newestName = "dougbot-2026-12-28-030000.tar.gz";
    const srcFile = join(srcDir, newestName);
    const payload = Buffer.alloc(16 * 1024 * 1024, 0x5a);
    writeFileSync(srcFile, payload);

    let maxLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 5;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, 5);

    const ok = await copyBackupOut(srcFile, dstDir);
    clearInterval(timer);

    expect(ok).toBe(true);
    expect(maxLagMs).toBeLessThan(100);
    const copiedPath = join(dstDir, newestName);
    expect(existsSync(copiedPath)).toBe(true);
    expect(existsSync(`${copiedPath}.tmp`)).toBe(false);
    expect(readFileSync(copiedPath).length).toBe(payload.length);

    // Oldest dougbot-* pruned; 2 newest dougbot-*, legacy agentes-*, and unrelated file stay.
    expect(existsSync(join(dstDir, "dougbot-2026-12-25-030000.tar.gz"))).toBe(false);
    expect(existsSync(join(dstDir, "dougbot-2026-12-26-030000.tar.gz"))).toBe(true);
    expect(existsSync(join(dstDir, "agentes-2026-12-20-030000.tar.gz"))).toBe(true);
    expect(existsSync(join(dstDir, "notes.tar.gz"))).toBe(true);

    // Missing destination or non-directory returns false without throwing or leaving temp files.
    expect(await copyBackupOut(srcFile, join(root, "does-not-exist"))).toBe(false);
    const regularFile = join(root, "not-a-dir");
    writeFileSync(regularFile, "x");
    expect(await copyBackupOut(srcFile, regularFile)).toBe(false);
  });

  test("readUnixSystemName runs asynchronously on macOS and Linux with no execFileSync", async () => {
    const calls: Array<{ file: string; args: readonly string[]; timeout: number }> = [];
    const macName = await readUnixSystemName(
      async (file, args, opts) => {
        calls.push({ file, args, timeout: opts.timeout });
        return "  Marina Costa \n";
      },
      true,
      "marina",
    );
    expect(macName).toBe("Marina Costa");
    expect(calls[0]).toEqual({ file: "id", args: ["-F"], timeout: 3000 });

    const linuxName = await readUnixSystemName(
      async (file, args, opts) => {
        calls.push({ file, args, timeout: opts.timeout });
        return "ana:x:1000:1000:Ana Beatriz,Room 12,555-0100:/home/ana:/bin/bash\n";
      },
      false,
      "ana",
    );
    expect(linuxName).toBe("Ana Beatriz");
    expect(calls[1]).toEqual({ file: "getent", args: ["passwd", "ana"], timeout: 3000 });

    expect(await readUnixSystemName(async () => "x", false, undefined)).toBeNull();
    expect(
      await readUnixSystemName(
        async () => {
          throw new Error("getent missing");
        },
        false,
        "ana",
      ),
    ).toBeNull();

    const src = readSrc("electron/main/local-server.ts");
    const unixSection = src.slice(
      src.indexOf("function unixSystemName()"),
      src.indexOf("export function serverVersions("),
    );
    expect(unixSection).not.toContain("execFileSync");
  });
});
