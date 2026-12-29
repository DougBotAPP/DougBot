import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_APP_ICON, madeIcons } from "@dougbot/client/lib/app-icons";
import { kitFaceSpec, kitSvg } from "@dougbot/ui/brand/bot-kit";
import {
  avatarBitmapKey,
  clearAvatarBitmaps,
  createLruCache,
  peekBotAvatarUri,
  rasterizeBotAvatarUri,
  setAvatarByteRasterizer,
  setAvatarFileBackend,
  setAvatarRasterizer,
  withSvgDimensions,
} from "../src/agent/bot-bitmap-cache";
import { agentLookCount, clearAgentLooks, lookOf, MAX_AGENT_LOOKS, rememberAgentLooks } from "../src/agent/looks";
import { INK_ALPHAS, inkOrbitCells, orbitCells } from "../src/agent/orbit";
import { compile, cornerRadii, RecordingContext, rectsToSvg } from "../src/agent/recorder";
import { botDoAgente, iconColorOf } from "../src/brand/bots";
import { CarController, type CarDeps } from "../src/features/carplay/controller";
import { CAR_AGENTS_MAX, CAR_MIC_EVERY_MS, carAgents } from "../src/features/carplay/logic";
import type { CarEvent, CarNative } from "../src/features/carplay/native";
import { iconOfNativeName, nativeIconName, phoneIcons } from "../src/features/me/app-icon-names";
import {
  chatChannelOf,
  inConversation,
  normalizeHandle,
  openIssuesWithMe,
  PHOTO_MAX_BASE64,
  photoContentType,
  workspacesBeyond,
} from "../src/features/me/logic";
import {
  TALK_AGENTS_MAX,
  type TalkAgent,
  talkAgentsFrom,
  talkFromUrl,
  withWorkspaceAgents,
} from "../src/features/shortcuts/logic";
import { prefixesFrom, pushPlace, serverListFrom, sharedAccounts } from "../src/lib/server-choice";

const APP = path.join(import.meta.dir, "..");
const readSrc = (rel: string) => fs.readFileSync(path.join(APP, rel), "utf8");

// Compatible native mocks for importing `features/push/actions.ts` without polluting other test files.
const secureStore = new Map<string, string>();
let getCategoriesCalls = 0;
let setCategoryCalls = 0;
let failSetCategory = false;
const registeredNativeCategories: Array<{
  identifier: string;
  actions: Array<{ identifier: string; buttonTitle: string }>;
}> = [];

mock.module("expo-secure-store", () => ({
  getItem: (key: string) => secureStore.get(key) ?? null,
  setItem: (key: string, value: string) => void secureStore.set(key, value),
  getItemAsync: async (key: string) => secureStore.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void secureStore.set(key, value),
  deleteItemAsync: async (key: string) => void secureStore.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));
mock.module("expo-crypto", () => ({ randomUUID, getRandomBytes: randomBytes }));
mock.module("expo-linking", () => ({ createURL: (p: string) => `agenteschat://${p}` }));
mock.module("expo-web-browser", () => ({ openAuthSessionAsync: async () => ({ type: "cancel" }) }));
mock.module("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: "ios", Version: "18.4" },
}));
mock.module("expo-notifications", () => ({
  getNotificationCategoriesAsync: async () => {
    getCategoriesCalls++;
    return registeredNativeCategories;
  },
  setNotificationCategoryAsync: async (
    identifier: string,
    actions: Array<{ identifier: string; buttonTitle: string }>,
  ) => {
    setCategoryCalls++;
    if (failSetCategory) throw new Error("native failure");
    const idx = registeredNativeCategories.findIndex((c) => c.identifier === identifier);
    if (idx >= 0) registeredNativeCategories[idx] = { identifier, actions };
    else registeredNativeCategories.push({ identifier, actions });
    return { identifier, actions };
  },
  dismissNotificationAsync: async () => {},
  getPresentedNotificationsAsync: async () => [],
  scheduleNotificationAsync: async () => "",
  registerTaskAsync: async () => {},
  addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
  getLastNotificationResponse: () => null,
  BackgroundNotificationTaskResult: { NoData: 1, NewData: 2 },
}));
mock.module("expo-task-manager", () => ({
  defineTask: () => {},
}));

const { clearPushActionCaches, ensureButtons, MAX_PRESSED_CACHE, runBlockPress } = await import(
  "../src/features/push/actions"
);

afterEach(() => {
  setAvatarRasterizer(null);
  setAvatarByteRasterizer(null);
  setAvatarFileBackend(null);
  clearAvatarBitmaps();
  clearAgentLooks();
  clearPushActionCaches();
  registeredNativeCategories.length = 0;
  getCategoriesCalls = 0;
  setCategoryCalls = 0;
  failSetCategory = false;
});

describe("bot-bitmap-cache optimizations", () => {
  test("createLruCache keeps exact LRU ordering while fast-pathing newest hits and updates", () => {
    const cache = createLruCache<string, number>(3);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    // Repeated hits & in-place updates on the newest key keep order intact.
    expect(cache.get("c")).toBe(3);
    expect(cache.get("c")).toBe(3);
    cache.set("c", 30);
    expect(cache.get("c")).toBe(30);
    // Reading "a" promotes it to newest; inserting "d" evicts "b".
    expect(cache.get("a")).toBe(1);
    cache.set("d", 4);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(30);
    expect(cache.get("d")).toBe(4);
    expect(cache.size()).toBe(3);
    cache.clear();
    expect(cache.size()).toBe(0);
    expect(cache.get("a")).toBeUndefined();
  });

  test("avatarBitmapKey memoizes path hashes and stays distinct across body paths and options", () => {
    const rosa = kitFaceSpec(botDoAgente({ handle: "rosa", name: "Rosa" }));
    const pedro = kitFaceSpec(botDoAgente({ handle: "pedro", name: "Pedro" }));
    const k1 = avatarBitmapKey(rosa, "ok", 96, true, false);
    const k2 = avatarBitmapKey(rosa, "ok", 96, true, false);
    expect(k1).toBe(k2);
    expect(avatarBitmapKey(pedro, "ok", 96, true, false)).not.toBe(k1);
    expect(avatarBitmapKey(rosa, "ok", 96, false, false)).not.toBe(k1);
    expect(avatarBitmapKey(rosa, "ok", 96, true, true)).not.toBe(k1);
    // Bounded path hash cache handles >300 distinct body paths cleanly.
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const custom = { ...rosa, corpo: { ...rosa.corpo, d: `M0 0 L${i} ${i + 1} Z` } };
      seen.add(avatarBitmapKey(custom, "ok", 64, true));
    }
    expect(seen.size).toBe(300);
  });

  test("withSvgDimensions fast path and fallback handle all root SVG forms identically", () => {
    expect(withSvgDimensions("<svg><g/></svg>", 48)).toBe('<svg width="48" height="48"><g/></svg>');
    expect(withSvgDimensions('<svg viewBox="0 0 100 100"><rect width="10" height="10"/></svg>', 64)).toBe(
      '<svg width="64" height="64" viewBox="0 0 100 100"><rect width="10" height="10"/></svg>',
    );
    expect(withSvgDimensions('<svg width=\'24\' height="24" stroke-width="2" viewBox="0 0 24 24"></svg>', 96)).toBe(
      '<svg width="96" height="96" stroke-width="2" viewBox="0 0 24 24"></svg>',
    );
    expect(withSvgDimensions('<?xml version="1.0"?><svg width="10" height="10" viewBox="0 0 10 10"/>', 32)).toBe(
      '<?xml version="1.0"?><svg width="32" height="32" viewBox="0 0 10 10"/>',
    );
    expect(withSvgDimensions('<svgfoo width="10"><svg viewBox="0 0 10 10"/></svgfoo>', 40)).toBe(
      '<svgfoo width="10"><svg width="40" height="40" viewBox="0 0 10 10"/></svgfoo>',
    );
    const spec = kitFaceSpec(botDoAgente({ handle: "sony", name: "Sony" }));
    const realSvg = kitSvg(spec, { estado: "ok", size: 32, claro: true, id: "s1" });
    expect(withSvgDimensions(realSvg, 96)).toMatch(/^<svg width="96" height="96" /);
  });

  test("rasterizeBotAvatarUri reuses computed disk filename and caches disk hits in memory", () => {
    const files = new Map<string, string>();
    let reads = 0;
    let writes = 0;
    let byteDraws = 0;
    setAvatarFileBackend({
      readUri(fileName) {
        reads++;
        return files.get(fileName) ?? null;
      },
      writePng(fileName, bytes) {
        writes++;
        const uri = `file:///cache/${fileName}?len=${bytes.length}`;
        files.set(fileName, uri);
        return uri;
      },
    });
    setAvatarByteRasterizer(() => {
      byteDraws++;
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    });
    const xml = '<svg viewBox="0 0 10 10"><circle r="4"/></svg>';
    const u1 = rasterizeBotAvatarUri("bot|96", xml, 96);
    expect(u1).toContain("file:///cache/bot-v1-");
    expect(reads).toBe(1);
    expect(writes).toBe(1);
    expect(byteDraws).toBe(1);
    // Second call hits memory LRU without touching disk backend or rasterizer.
    expect(rasterizeBotAvatarUri("bot|96", xml, 96)).toBe(u1);
    expect(reads).toBe(1);
    expect(writes).toBe(1);
    // After memory clear, peekBotAvatarUri warms memory from disk without rasterizing.
    clearAvatarBitmaps();
    expect(peekBotAvatarUri("bot|96")).toBe(u1);
    expect(reads).toBe(2);
    expect(byteDraws).toBe(1);
  });
});

describe("push/actions IPC caching and bounded pressed cache", () => {
  const buttons = [
    { id: "block:ok", title: "Confirmar", background: true },
    { id: "open", title: "Abrir" },
  ];

  test("ensureButtons caches registered category signatures (N -> 1 native IPC calls) and retries failures", async () => {
    // First call queries native categories and registers.
    expect(await ensureButtons("doug.block.abc1", buttons)).toBe(true);
    expect(getCategoriesCalls).toBe(1);
    expect(setCategoryCalls).toBe(1);

    // 20 repeated pushes with the same category & buttons perform zero native IPC calls.
    for (let i = 0; i < 20; i++) {
      expect(await ensureButtons("doug.block.abc1", buttons)).toBe(false);
    }
    expect(getCategoriesCalls).toBe(1);
    expect(setCategoryCalls).toBe(1);

    // Changing a button invalidates the cached signature and re-registers.
    const changed = [{ id: "block:ok", title: "Aprovar", background: true }];
    expect(await ensureButtons("doug.block.abc1", changed)).toBe(true);
    expect(getCategoriesCalls).toBe(2);
    expect(setCategoryCalls).toBe(2);

    // Failed native registration does not poison the cache, so the next push retries.
    failSetCategory = true;
    expect(await ensureButtons("doug.block.retry", buttons)).toBe(true);
    expect(getCategoriesCalls).toBe(3);
    expect(setCategoryCalls).toBe(3);
    failSetCategory = false;
    expect(await ensureButtons("doug.block.retry", buttons)).toBe(true);
    expect(getCategoriesCalls).toBe(4);
    expect(setCategoryCalls).toBe(4);
    expect(await ensureButtons("doug.block.retry", buttons)).toBe(false);
    expect(getCategoriesCalls).toBe(4);

    // Clearing caches forces a fresh native check, which warms the cache from native hit.
    clearPushActionCaches();
    expect(await ensureButtons("doug.block.retry", buttons)).toBe(false);
    expect(getCategoriesCalls).toBe(5);
    expect(setCategoryCalls).toBe(4);
    expect(await ensureButtons("doug.block.retry", buttons)).toBe(false);
    expect(getCategoriesCalls).toBe(5);
  });

  test("runBlockPress deduplicates presses and bounds the pressed cache at MAX_PRESSED_CACHE", async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const makeResponse = (id: string) =>
      ({
        actionIdentifier: "block:confirm",
        notification: {
          request: {
            identifier: id,
            content: {
              data: {
                orgId: "o1",
                blockId: "b1",
                blockVersion: "1",
                notificationId: id,
              },
            },
          },
        },
      }) as never;

    try {
      // Pressing the same notification twice sends once.
      expect(await runBlockPress(makeResponse("n-0"))).toBe(true);
      expect(await runBlockPress(makeResponse("n-0"))).toBe(true);
      expect(fetchCalls).toBe(1);

      // Pushing MAX_PRESSED_CACHE additional unique presses evicts "n-0" (FIFO bound).
      for (let i = 1; i <= MAX_PRESSED_CACHE; i++) {
        await runBlockPress(makeResponse(`n-${i}`));
      }
      expect(fetchCalls).toBe(1 + MAX_PRESSED_CACHE);
      // Most recent entry is still deduplicated.
      await runBlockPress(makeResponse(`n-${MAX_PRESSED_CACHE}`));
      expect(fetchCalls).toBe(1 + MAX_PRESSED_CACHE);
      // Oldest entry ("n-0") was evicted to keep memory bounded.
      await runBlockPress(makeResponse("n-0"));
      expect(fetchCalls).toBe(2 + MAX_PRESSED_CACHE);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("app-icon and app-icon-names optimizations", () => {
  test("nativeIconName and iconOfNativeName round-trip all 325 icons on iOS and Android", () => {
    const all = phoneIcons();
    expect(all).toHaveLength(5 + madeIcons().length);
    for (const icon of all) {
      const iosName = nativeIconName(icon, "ios");
      const androidName = nativeIconName(icon, "android");
      expect(iconOfNativeName(iosName, "ios")).toEqual(icon);
      expect(iconOfNativeName(androidName, "android")).toEqual(icon);
    }
    expect(iconOfNativeName(null, "ios")).toBe(DEFAULT_APP_ICON);
    expect(iconOfNativeName("UnknownAlias", "android")).toBe(DEFAULT_APP_ICON);
  });

  test("useAppIcon memoizes setter & return object and skips redundant native.set calls", () => {
    const source = readSrc("src/features/me/app-icon.ts");
    expect(source).toContain("useCallback(");
    expect(source).toContain("useMemo(() => ({ supported, icon, set })");
    expect(source).toContain("samePhoneIcon(current.icon, icon)");
  });
});

describe("Expo config plugins: incremental I/O and target caching", () => {
  const withCarPlay = require("../plugins/with-carplay") as {
    (config: Record<string, unknown>): Record<string, unknown>;
    copyIfChanged(src: string, dst: string): boolean;
    faces(root: string): string[];
  };
  const withAppleTargets = require("../plugins/with-apple-targets") as {
    (config: Record<string, unknown>, props?: { targets?: string[]; root?: string }): Record<string, unknown>;
    resolveTargetConfig(dir: string): string;
  };
  const withTalkShortcuts = require("../plugins/with-talk-shortcuts") as {
    (config: Record<string, unknown>): Record<string, unknown>;
    copyIfChanged(src: string, dst: string): boolean;
    languagesOf(root: string): string[];
  };
  const withTalkEntry = require("../plugins/with-talk-entry") as {
    (config: Record<string, unknown>): Record<string, unknown>;
    launcherShortcuts(manifest: Record<string, unknown>): Record<string, unknown>;
    shortcutsXml(pkg: string): string;
  };

  test("copyIfChanged copies missing or changed files (including same-length edits) and skips identical ones", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "w26-copy-"));
    try {
      const src = path.join(dir, "src.txt");
      const dst = path.join(dir, "dst.txt");
      fs.writeFileSync(src, "alpha");
      expect(withCarPlay.copyIfChanged(src, dst)).toBe(true);
      expect(fs.readFileSync(dst, "utf8")).toBe("alpha");
      expect(withCarPlay.copyIfChanged(src, dst)).toBe(false);
      // Same byte length, different content within the same ms must still copy.
      fs.writeFileSync(src, "bravo");
      expect(withCarPlay.copyIfChanged(src, dst)).toBe(true);
      expect(fs.readFileSync(dst, "utf8")).toBe("bravo");
      // Same behavior in with-talk-shortcuts.
      expect(withTalkShortcuts.copyIfChanged(src, dst)).toBe(false);
      fs.writeFileSync(src, "charlie");
      expect(withTalkShortcuts.copyIfChanged(src, dst)).toBe(true);
      expect(fs.readFileSync(dst, "utf8")).toBe("charlie");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with-apple-targets skips work on empty targets and resolves .js/.json configs cleanly", () => {
    const cfg = { name: "DougBot", slug: "dougbot" };
    expect(withAppleTargets(cfg, { targets: [] })).toBe(cfg);
    expect(withAppleTargets(cfg)).toBe(cfg);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "w26-targets-"));
    try {
      expect(() => withAppleTargets.resolveTargetConfig(dir)).toThrow(/Missing expo-target\.config/);
      const jsonCfg = path.join(dir, "expo-target.config.json");
      fs.writeFileSync(jsonCfg, JSON.stringify({ type: "widget" }));
      expect(withAppleTargets.resolveTargetConfig(dir)).toBe(jsonCfg);
      const jsCfg = path.join(dir, "expo-target.config.js");
      fs.writeFileSync(jsCfg, "module.exports = { type: 'widget' };");
      expect(withAppleTargets.resolveTargetConfig(dir)).toBe(jsCfg);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with-talk-shortcuts languagesOf matches the string catalog without full Object.values allocation", () => {
    const langs = withTalkShortcuts.languagesOf(APP);
    expect(langs).toContain("en");
    expect(langs).toContain("pt-BR");
  });

  test("with-talk-entry launcherShortcuts preserves unrelated meta-data and skips redundant XML writes", async () => {
    const manifest = {
      manifest: {
        application: [
          {
            activity: [
              {
                $: { "android:name": ".MainActivity" },
                "intent-filter": [{ category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }] }],
                "meta-data": [{ $: { "android:name": "other.meta", "android:value": "1" } }],
              },
            ],
            "activity-alias": [
              {
                $: { "android:name": ".AppIconMoon" },
                "intent-filter": [{ category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }] }],
              },
            ],
          },
        ],
      },
    };
    withTalkEntry.launcherShortcuts(manifest);
    const mainMeta = manifest.manifest.application[0]?.activity[0]?.["meta-data"];
    expect(mainMeta).toHaveLength(2);
    expect(mainMeta?.[0]?.$["android:name"]).toBe("other.meta");
    expect(mainMeta?.[1]?.$["android:name"]).toBe("android.app.shortcuts");
    const aliasMeta = manifest.manifest.application[0]?.["activity-alias"][0]?.["meta-data"];
    expect(aliasMeta).toHaveLength(1);
    // Re-running keeps the exact meta-data array reference on clean aliases.
    withTalkEntry.launcherShortcuts(manifest);
    expect(manifest.manifest.application[0]?.["activity-alias"][0]?.["meta-data"]).toBe(aliasMeta);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "w26-entry-"));
    const origWrite = fs.writeFileSync;
    let writes = 0;
    fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      writes++;
      return origWrite(...args);
    }) as typeof fs.writeFileSync;
    try {
      const cfg = withTalkEntry({ name: "DougBot", slug: "dougbot", android: { package: "app.dougbot" } }) as {
        mods: { android: { dangerous: (c: Record<string, unknown>) => Promise<unknown> } };
      };
      const req = {
        android: { package: "app.dougbot" },
        modRequest: { projectRoot: APP, platformProjectRoot: dir, projectName: "DougBot" },
        modResults: {},
      };
      await cfg.mods.android.dangerous(req);
      expect(writes).toBe(1);
      await cfg.mods.android.dangerous(req);
      expect(writes).toBe(1);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agent looks, recorder, orbit, and brand/bots optimizations", () => {
  test("rememberAgentLooks preserves identity when unchanged and bounds cache at MAX_AGENT_LOOKS", () => {
    const sample = { id: "a1", color: "green" as const, eyes: "round" as const, name: "Ada" };
    rememberAgentLooks([sample]);
    const firstRef = lookOf("a1");
    expect(firstRef).toEqual(sample);
    rememberAgentLooks([{ ...sample }]);
    expect(lookOf("a1")).toBe(firstRef);
    rememberAgentLooks([{ ...sample, role: "Writer" }]);
    expect(lookOf("a1")).not.toBe(firstRef);
    expect(lookOf("a1")?.role).toBe("Writer");

    // Bound check: inserting > MAX_AGENT_LOOKS entries evicts the oldest.
    const batch = Array.from({ length: MAX_AGENT_LOOKS + 40 }, (_, i) => ({
      id: `bulk-${i}`,
      color: "sky" as const,
      eyes: "dots" as const,
    }));
    rememberAgentLooks(batch);
    expect(agentLookCount()).toBe(MAX_AGENT_LOOKS);
    expect(lookOf("a1")).toBeUndefined();
    expect(lookOf(`bulk-${MAX_AGENT_LOOKS + 39}`)).toBeDefined();
  });

  test("recorder cornerRadii, copy-on-write path, and rectsToSvg produce exact output", () => {
    expect(cornerRadii(4, 20, 20)).toEqual([4, 4, 4, 4]);
    expect(cornerRadii(50, 20, 10)).toEqual([5, 5, 5, 5]);
    expect(cornerRadii(-2, 20, 20)).toEqual([0, 0, 0, 0]);
    expect(cornerRadii([1, 2, 3], 20, 20)).toEqual([1, 2, 3, 2]);
    expect(cornerRadii([1, "bad", 3, 4], 20, 20)).toEqual([1, 0, 3, 4]);
    expect(cornerRadii(undefined, 20, 20)).toEqual([0, 0, 0, 0]);

    const rec = new RecordingContext();
    rec.beginPath();
    rec.moveTo(0, 0);
    rec.lineTo(10, 0);
    rec.fill();
    // Mutating after fill triggers copy-on-write so the earlier command's path is unaffected.
    rec.lineTo(10, 10);
    rec.stroke();
    expect(rec.commands[0]?.op === "fill" ? rec.commands[0].path : []).toHaveLength(2);
    expect(rec.commands[1]?.op === "stroke" ? rec.commands[1].path : []).toHaveLength(3);
    expect(compile(rec.commands)).toHaveLength(2);

    expect(rectsToSvg([0, 0, 2, 3, 1.25, -2.5, 0.5, 1.5, 1, 1, 0, 2, 2, 2, -1.5, 1])).toBe(
      "M0 0h2v3h-2ZM1.25 -2.5h0.5v1.5h-0.5ZM1 1h0v2h0ZM2 2h-1.5v1h1.5Z",
    );
  });

  test("orbitCells and inkOrbitCells reuse cached frames and handle out-of-range heads", () => {
    const a = inkOrbitCells(2);
    const b = inkOrbitCells(2);
    expect(a).toBe(b);
    expect(a[2]?.opacity).toBe(INK_ALPHAS[0]);
    expect(inkOrbitCells(10)).toBe(a);
    expect(inkOrbitCells(-6)).toBe(a);

    const o1 = orbitCells("sky", "#f4f4f1", 3);
    const o2 = orbitCells("sky", "#f4f4f1", 3);
    expect(o1).toBe(o2);
    expect(o1.filter((c) => c.opacity === 1)).toHaveLength(3);
    // Exercise palette eviction across > 32 palettes.
    for (let i = 0; i < 40; i++) {
      expect(orbitCells("sky", `#${i.toString(16).padStart(6, "0")}`, i & 7)).toHaveLength(8);
    }
  });

  test("bots iconColorOf and botDoAgente stay accurate with Set lookups and memoization", () => {
    expect(iconColorOf("#EC4899")).toBe("pink");
    expect(iconColorOf("#EC4899")).toBe("pink");
    expect(iconColorOf("#22D3EE")).toBe("cyan");
    expect(iconColorOf("#9CA3AF")).toBe("white");
    expect(iconColorOf("bad")).toBe("white");
    const resolved = botDoAgente({
      name: "Ada",
      look: { shape: "hexagono", material: "vidro", color: "rosa", eyes: "normal" },
    });
    expect(resolved.forma).toBe("hexagono");
  });
});

describe("me/logic, server-choice, carplay, shortcuts, and WatchPage optimizations", () => {
  test("photoContentType handles multi-megabyte data URIs without full-string copies", () => {
    const bigJpeg = `data:image/jpeg;base64,/9j/${"A".repeat(PHOTO_MAX_BASE64)}`;
    const bigPng = `data:image/png;base64,iVBORw0KGgo${"B".repeat(200_000)}`;
    const bigWebp = `data:image/webp;base64,UklGR${"C".repeat(200_000)}`;
    expect(photoContentType("image/png", "wrong.png", bigJpeg)).toBe("image/jpeg");
    expect(photoContentType(null, null, bigPng)).toBe("image/png");
    expect(photoContentType(null, null, bigWebp)).toBe("image/webp");
    expect(photoContentType(null, "avatar.PNG", "data:bad")).toBe("image/png");
    expect(normalizeHandle("  @Ana ")).toBe("ana");
    expect(chatChannelOf("/chat/ch-123?thread=t1")).toBe("ch-123");
    expect(
      openIssuesWithMe(
        [
          { status: "open", assignees: [{ type: "person", id: "u1" }] },
          { status: "done", assignees: [{ type: "person", id: "u1" }] },
          { status: "canceled", assignees: [{ type: "person", id: "u1" }] },
          {
            status: "in_progress",
            assignees: [
              { type: "agent", id: "u1" },
              { type: "person", id: "u1" },
            ],
          },
        ],
        "u1",
      ),
    ).toBe(2);
    const has = inConversation(
      [
        { id: "c1", isMember: true },
        { id: "c2", isMember: false },
      ],
      [{ channelId: "dm1", tabs: [{ channelId: "tab1" }] }],
    );
    expect(has("c1")).toBe(true);
    expect(has("c2")).toBe(false);
    expect(has("dm1")).toBe(true);
    expect(has("tab1")).toBe(true);
    expect(
      workspacesBeyond(
        [
          { current: true, failed: false, orgs: [{ id: "o1" }, { id: "o2" }] },
          { current: false, failed: true, orgs: [] },
        ],
        "o1",
      ),
    ).toEqual({ others: 1, servers: 1 });
  });

  test("server-choice deduplicates large lists in O(N) and resolves pushPlace & sharedAccounts accurately", () => {
    expect(prefixesFrom(JSON.stringify({ "https://a.example": "p1", "https://b.example": "p1" }), "x", "b")).toEqual({
      "https://a.example": "p1",
    });
    const raw = JSON.stringify([
      "https://a.example",
      "https://b.example",
      "https://a.example",
      "https://a.example#u2",
      "https://a.example#u2",
    ]);
    expect(serverListFrom(raw)).toEqual(["https://a.example", "https://b.example", "https://a.example#u2"]);
    const places = ["https://a.example", "https://a.example#2", "https://a.example#3", "https://b.example"];
    const accounts = {
      "https://a.example": { id: "u1", name: "A", email: "a@x" },
      "https://a.example#2": { id: "u2", name: "B", email: "b@x" },
      "https://a.example#3": { id: "u2", name: "B dup", email: "b@x" },
      "https://b.example": { id: "u3", name: "C", email: "c@x" },
    };
    expect(sharedAccounts("https://a.example", places, accounts)).toEqual(["u2"]);
    expect(pushPlace("https://a.example", "https://a.example", places, { user: "u1", accounts })).toEqual({
      kind: "here",
    });
    expect(pushPlace("https://a.example", "https://a.example", places, { user: "u2", accounts })).toEqual({
      kind: "switch",
      server: "https://a.example#2",
    });
    expect(pushPlace("https://a.example", "https://a.example", places, { user: "u9", accounts })).toEqual({
      kind: "gone",
    });
    expect(pushPlace("https://b.example", "https://a.example", places, { accounts })).toEqual({
      kind: "switch",
      server: "https://b.example",
    });
  });

  test("carAgents promotes currentId within limit and CarController.waitForMic avoids overlapping status IPC", async () => {
    const list = Array.from({ length: 50 }, (_, i) => ({ id: `a${i}` }));
    const picked = carAgents(list, "a42", 100);
    expect(picked).toHaveLength(CAR_AGENTS_MAX);
    expect(picked[0]?.id).toBe("a42");
    expect(picked.filter((a) => a.id === "a42")).toHaveLength(1);

    jest.useFakeTimers();
    try {
      let send: (e: CarEvent) => void = () => {};
      let statusCalls = 0;
      let resolvePendingStatus:
        | ((s: { connected: boolean; active: boolean; mic: "denied" | "granted"; maxItems: number }) => void)
        | null = null;
      const native: CarNative = {
        status: () => {
          statusCalls++;
          if (statusCalls <= 2) {
            return Promise.resolve({ connected: true, active: false, mic: "denied" as const, maxItems: 12 });
          }
          return new Promise((resolve) => {
            resolvePendingStatus = resolve;
          });
        },
        showVoice: async () => true,
        setState: () => {},
        showNotice: async () => true,
        showAgents: async () => true,
        onEvent: (fn) => {
          send = fn;
        },
      };
      const deps: CarDeps = {
        native,
        agents: async () => ({ agents: [], chosen: null }),
        call: async () => {
          throw new Error("unused");
        },
        approvals: async () => [],
        busy: () => false,
        t: (k) => k,
        now: () => Date.now(),
      };
      const car = new CarController(deps);
      await car.start();
      send({ type: "active" });
      for (let i = 0; i < 20; i++) await Promise.resolve();
      const beforeWait = statusCalls;
      // Advance across 3 polling intervals while the first poll promise is still in flight.
      jest.advanceTimersByTime(CAR_MIC_EVERY_MS * 3);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      // Only 1 in-flight poll should have been issued (no stacked IPC calls).
      expect(statusCalls).toBe(beforeWait + 1);
      resolvePendingStatus?.({ connected: true, active: true, mic: "denied", maxItems: 12 });
      for (let i = 0; i < 10; i++) await Promise.resolve();
      send({ type: "background" });
    } finally {
      jest.useRealTimers();
    }
  });

  test("shortcuts logic parses URLs, filters places via Set, and caps withWorkspaceAgents early", () => {
    expect(talkFromUrl("dougbot://talk?org=o1&agent=a2&mode=dictate&k=0123456789abcdef")).toEqual({
      ask: { org: "o1", agent: "a2", mode: "dictate" },
      proof: "0123456789abcdef",
    });
    const mk = (id: string, place: string, orgId = "o1"): TalkAgent => ({
      place,
      orgId,
      id,
      name: id,
      workspace: orgId,
    });
    const p1 = "https://p1.example";
    const p2 = "https://p2.example";
    const p3 = "https://p3.example";
    const p4 = "https://p4.example";
    const places = [p1, p2, p3, p4];
    const stored = JSON.stringify([mk("a1", p1), mk("a2", "https://gone.example"), mk("a3", p4)]);
    expect(talkAgentsFrom(stored, places).map((a) => a.id)).toEqual(["a1", "a3"]);
    const many = Array.from({ length: 90 }, (_, i) => mk(`n${i}`, p1));
    const capped = withWorkspaceAgents([mk("old", p2)], { place: p1, orgId: "o1" }, many);
    expect(capped).toHaveLength(TALK_AGENTS_MAX);
    expect(capped[0]?.id).toBe("n0");
  });

  test("WatchPage avoids duplicate watchBridge.status() IPC calls on sync", () => {
    const source = readSrc("src/features/watch/WatchPage.tsx");
    expect(source).toContain("const latest = refresh();");
    expect(source).toContain("latest.watchAppInstalled");
    expect(source).not.toContain("watchBridge.status().watchAppInstalled");
    expect(source).toContain("const WATCH_VARS = { watch: WATCH_NAME } as const;");
  });
});
