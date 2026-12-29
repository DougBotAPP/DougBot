import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { kitFaceSpec } from "@dougbot/ui/brand/bot-kit";
import {
  array,
  bool,
  exhaust,
  forAll,
  type Gen,
  int,
  oneOf,
  pick,
  product,
  record,
  string,
  tuple,
} from "../../../packages/ui/testing/property";
import {
  avatarBitmapCount,
  avatarBitmapKey,
  avatarPixelSize,
  clearAvatarBitmaps,
  createLruCache,
  MAX_AVATAR_BITMAP_PX,
  rasterizeBotAvatarUri,
  setAvatarRasterizer,
  withSvgDimensions,
} from "../src/agent/bot-bitmap-cache";
import { botDoAgente } from "../src/brand/bots";
import {
  buildChatsVirtualItems,
  type ChatsVirtualInput,
  chatsItemKey,
  estimatedChatsItemSize,
  getChatsItemType,
} from "../src/features/chats/chats-list-items";
import type { LabRow } from "../src/features/chats/lab-list";
import type { ConversationRow, HomeBlock } from "../src/features/chats/logic";
import { FEATURES } from "../src/features/i18n/locales";
import {
  canDownloadDesignSlide,
  canDownloadDesignZip,
  designDownloadFileName,
  designZipFileName,
  replaceFileExtension,
  sniffImageFormat,
  videoDownloadFileName,
} from "../src/features/review/design-logic";
import {
  ANDROID_TAB_PILL_PAD_X,
  androidActivePillFrame,
  androidShowSearchOrb,
} from "../src/features/shell/android-tab-bar-logic";
import { androidTabBarBottom, androidTabBarClearance, TAB_ROOT_GAP, tabRootEnd } from "../src/features/shell/places";
import { MOBILE } from "../src/i18n/merge";
import {
  ANDROID_GLASS_INTENSITY,
  androidGlassIntensity,
  androidGlassOverlay,
  androidGpuBlurSupported,
} from "../src/ui/android/glass-android";
import {
  COMMIT_VELOCITY_X,
  clamp01,
  SCRIM_MAX_OPACITY,
  shouldCommitSwipeBack,
  swipeBackProgress,
  swipeBackScrimOpacity,
} from "../src/ui/android/swipe-back-logic";

const RUNS = 200;
const holds = <T>(g: Gen<T>, prop: (value: T) => unknown) => expect(forAll(g, prop, { runs: RUNS })).toBe(RUNS);
const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");
const mobileFile = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf8");

const floatGen = oneOf(
  int(-2000, 4000),
  pick([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    0,
    0.001,
    0.5,
    1.5,
    31.7,
    100.25,
    1e9,
    -1e9,
  ]),
);

function loadSheetDrag(): (dy: number) => number {
  const text = src("ui/Sheet.tsx");
  const start = text.indexOf("export function sheetDrag(");
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n}\n", start) + 2;
  const ts = text.slice(start, end).replace(/^export /, "");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`${ts}\nmodule.exports = sheetDrag;`);
  const mod = { exports: null as unknown };
  new Function("module", js)(mod);
  return mod.exports as (dy: number) => number;
}

const colorAlpha = (color: string): number => {
  if (/^#([0-9a-f]{6})$/i.test(color)) return 1;
  const m = /^rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([0-9.]+))?\)$/i.exec(color.trim());
  return m?.[1] ? Number(m[1]) : 1;
};

afterEach(() => {
  setAvatarRasterizer(null);
  clearAvatarBitmaps();
});

describe("property tests for fixed Android bugs & runtime invariants", () => {
  test("swipe-back-logic: boundedness, NaN immunity, scrim complement, and monotonic commit threshold", () => {
    holds(floatGen, (v) => {
      const c = clamp01(v);
      expect(Number.isFinite(c) && c >= 0 && c <= 1).toBe(true);
      const scrim = swipeBackScrimOpacity(v);
      expect(Number.isFinite(scrim) && scrim >= 0 && scrim <= SCRIM_MAX_OPACITY + 1e-12).toBe(true);
    });

    holds(tuple(floatGen, floatGen, floatGen), ([tx1, tx2, width]) => {
      const p1 = swipeBackProgress(tx1, width);
      expect(Number.isFinite(p1) && p1 >= 0 && p1 <= 1).toBe(true);
      if (Number.isFinite(tx1) && Number.isFinite(tx2) && tx1 <= tx2) {
        const p2 = swipeBackProgress(tx2, width);
        expect(p2).toBeGreaterThanOrEqual(p1);
        expect(swipeBackScrimOpacity(p2)).toBeLessThanOrEqual(swipeBackScrimOpacity(p1) + 1e-12);
      }
      if (!Number.isFinite(tx1) || !Number.isFinite(width) || width <= 0 || tx1 <= 0) {
        expect(shouldCommitSwipeBack(tx1, COMMIT_VELOCITY_X * 2, width)).toBe(false);
      } else {
        expect(shouldCommitSwipeBack(tx1, COMMIT_VELOCITY_X, width)).toBe(true);
        expect(shouldCommitSwipeBack(tx1, -COMMIT_VELOCITY_X, width)).toBe(false);
        if (Number.isFinite(tx2) && tx1 <= tx2 && shouldCommitSwipeBack(tx1, 0, width)) {
          expect(shouldCommitSwipeBack(tx2, 0, width)).toBe(true);
        }
      }
    });
  });

  test("glass-android: exhaustive API-31 gate, monotonic clamped intensity, and directional specular bevel", () => {
    const checked = exhaust(
      product(
        ["android", "ios", "web"] as const,
        [21, 29, 30, 31, 32, 35, "30", "31", "34", "bad", Number.NaN, Number.POSITIVE_INFINITY] as const,
      ),
      ([os, ver]) => {
        const num = typeof ver === "number" ? ver : Number.parseInt(String(ver), 10);
        const expected = os === "android" && Number.isFinite(num) && num >= 31;
        expect(androidGpuBlurSupported(os, ver)).toBe(expected);
      },
    );
    expect(checked).toBe(36);

    holds(tuple(floatGen, floatGen), ([a, b]) => {
      for (const liq of [false, true]) {
        const ia = androidGlassIntensity(a, liq);
        expect(Number.isInteger(ia)).toBe(true);
        expect(ia).toBeGreaterThanOrEqual(ANDROID_GLASS_INTENSITY.min);
        expect(ia).toBeLessThanOrEqual(ANDROID_GLASS_INTENSITY.max);
        if (Number.isFinite(a) && Number.isFinite(b) && a <= b) {
          expect(androidGlassIntensity(b, liq)).toBeGreaterThanOrEqual(ia);
        }
      }
      expect(androidGlassIntensity(a, true)).toBeLessThanOrEqual(androidGlassIntensity(a, false));
    });

    exhaust(product(["dark", "light"] as const, [false, true] as const), ([scheme, liquid]) => {
      const ov = androidGlassOverlay(scheme, liquid);
      expect(ov.borderWidth).toBe(1);
      expect(colorAlpha(ov.borderTopColor)).toBeGreaterThan(colorAlpha(ov.borderBottomColor));
      expect(colorAlpha(ov.borderTopColor)).toBeGreaterThanOrEqual(colorAlpha(ov.borderLeftColor));
      expect(colorAlpha(ov.borderTopColor)).toBeGreaterThan(colorAlpha(ov.borderRightColor));
    });
  });

  test("android-tab-bar-logic & places: non-overlapping pill geometry and safe finite clearances", () => {
    holds(tuple(floatGen, int(-2, 10), floatGen), ([slot, count, width]) => {
      const frame = androidActivePillFrame(slot, count, width);
      expect(Number.isFinite(frame.slotWidth) && frame.slotWidth >= 0).toBe(true);
      expect(Number.isFinite(frame.targetX) && frame.targetX >= 0).toBe(true);
      if (count >= 1 && Number.isFinite(width) && width > 40) {
        const prev = androidActivePillFrame(0, count, width);
        for (let i = 1; i < count; i++) {
          const cur = androidActivePillFrame(i, count, width);
          expect(cur.targetX).toBeGreaterThan(prev.targetX);
        }
        const last = androidActivePillFrame(count - 1, count, width);
        expect(last.targetX + last.slotWidth).toBeLessThanOrEqual(
          width - ANDROID_TAB_PILL_PAD_X * 2 + Math.max(1e-9, width * 1e-12),
        );
      }
      expect(typeof androidShowSearchOrb(slot)).toBe("boolean");
    });

    holds(floatGen, (inset) => {
      const bottom = androidTabBarBottom(inset);
      expect(Number.isFinite(bottom) && bottom >= 12).toBe(true);
      if (Number.isFinite(inset) && inset >= 0) expect(bottom).toBeGreaterThanOrEqual(inset);
      expect(tabRootEnd("android", inset)).toBe(androidTabBarClearance(inset) + TAB_ROOT_GAP);
    });
  });

  test("chats-list-items: unique keys, Doug never pinned, stable row keys across unread->read, closed unread never mis-pinned", () => {
    const mkAgent = (id: string, unread = 0): ConversationRow =>
      ({
        kind: "dm",
        key: `dm:${id}`,
        channelId: `c-${id}`,
        unread,
        with: { type: "agent", id, name: id },
      }) as never as ConversationRow;
    const mkCh = (id: string, unread = 0): ConversationRow =>
      ({ kind: "channel", key: `ch:${id}`, channelId: id, name: id, unread }) as never as ConversationRow;
    const toLab = (row: ConversationRow): LabRow => ({ key: row.key as never, name: row.key, at: null, row });

    const idGen = pick(["doug", "a1", "a2", "c1", "c2", "c3"] as const);
    const labGen = record({
      lab: bool,
      pinsChosen: bool,
      unreadOnly: bool,
      showPinnedDoug: bool,
      splitOn: bool,
      collapsedSec: bool,
      unreadIds: array(idGen, { max: 5 }),
      pinnedIds: array(idGen, { max: 5 }),
      restIds: array(idGen, { max: 6 }),
      pinnedSecCount: int(0, 4),
    });

    holds(labGen, (s) => {
      const unread = s.unreadIds.map((id) => toLab(mkAgent(id, 2)));
      const pinned = s.pinnedIds.map((id) => toLab(id.startsWith("c") ? mkCh(id) : mkAgent(id)));
      const rest = s.restIds.map((id) => toLab(id.startsWith("c") ? mkCh(id) : mkAgent(id)));
      const sections: HomeBlock[] = [
        {
          key: "agents",
          rows: pinned.map((x) => x.row),
          total: pinned.length,
          more: false,
          unread: [],
          pinned: s.pinnedSecCount,
        },
        {
          key: "cat-1" as never,
          name: "Cat",
          categoryId: "1",
          rows: [...pinned.map((x) => x.row), ...rest.map((x) => x.row)],
          total: pinned.length + rest.length,
          more: false,
          unread: unread.map((x) => x.row),
          pinned: s.pinnedSecCount,
        },
      ];
      const input: ChatsVirtualInput = {
        unreadSplit: s.splitOn ? { unread, pinned, rest } : null,
        labList: s.lab ? { pinned, rest } : null,
        sections,
        others: [{ id: "o1", name: "O1" }],
        archived: 1,
        collapsed: s.collapsedSec ? ["cat-1"] : [],
        lab: s.lab,
        pinsChosen: s.pinsChosen,
        pinnedId: "doug",
        openFolder: null,
        unreadOnly: s.unreadOnly,
        showPinnedDoug: s.showPinnedDoug,
      };
      const items = buildChatsVirtualItems(input);
      // Key uniqueness & item helpers.
      expect(new Set(items.map(chatsItemKey)).size).toBe(items.length);
      for (const item of items) {
        expect(estimatedChatsItemSize(item)).toBeGreaterThan(0);
        // An agent's or a person's row is one line, recycled only among its own.
        expect(getChatsItemType(item)).toBe(item.type === "row" && item.row.kind === "dm" ? "direct" : item.type);
        if (
          item.type === "row" &&
          item.row.kind === "dm" &&
          item.row.with.type === "agent" &&
          item.row.with.id === "doug"
        ) {
          expect(item.pinned).toBe(false);
        }
        // Closed-category unread subsets never carry pinned badges from open-section indices.
        if (!s.lab && s.collapsedSec && item.type === "row" && item.key.startsWith("section:cat-1:")) {
          expect(item.pinned).toBe(false);
        }
      }
    });

    // Stability across unread -> read transition in lab mode when rows are distinct.
    const row = mkAgent("u9", 1);
    const before = buildChatsVirtualItems({
      unreadSplit: { unread: [toLab(row)], pinned: [], rest: [toLab(mkAgent("other"))] },
      labList: { pinned: [], rest: [toLab(row), toLab(mkAgent("other"))] },
      sections: [],
      others: [],
      archived: 0,
      collapsed: [],
      lab: true,
      pinsChosen: false,
      pinnedId: undefined,
      openFolder: null,
      unreadOnly: false,
    });
    const after = buildChatsVirtualItems({
      unreadSplit: { unread: [], pinned: [], rest: [toLab({ ...row, unread: 0 }), toLab(mkAgent("other"))] },
      labList: { pinned: [], rest: [toLab({ ...row, unread: 0 }), toLab(mkAgent("other"))] },
      sections: [],
      others: [],
      archived: 0,
      collapsed: [],
      lab: true,
      pinsChosen: false,
      pinnedId: undefined,
      openFolder: null,
      unreadOnly: false,
    });
    const keyBefore = before.find((i) => i.type === "row" && i.row.key === row.key)?.key;
    const keyAfter = after.find((i) => i.type === "row" && i.row.key === row.key)?.key;
    expect(keyBefore).toBeDefined();
    expect(keyBefore).toBe(keyAfter);
  });

  test("bot-bitmap-cache: LRU capacity/recency model, integer bounds, and withSvgDimensions single/double-quote idempotence", () => {
    const opGen = record({ write: bool, k: int(0, 7), v: int(1, 50) });
    holds(tuple(int(1, 5), array(opGen, { max: 30 })), ([cap, ops]) => {
      const lru = createLruCache<string, number>(cap);
      const order: string[] = [];
      const ref = new Map<string, number>();
      const touch = (k: string) => {
        const at = order.indexOf(k);
        if (at !== -1) order.splice(at, 1);
        order.push(k);
      };
      for (const op of ops) {
        const key = `k${op.k}`;
        if (op.write) {
          lru.set(key, op.v);
          ref.set(key, op.v);
          touch(key);
          while (order.length > cap) {
            const drop = order.shift();
            if (drop !== undefined) ref.delete(drop);
          }
        } else {
          const got = lru.get(key);
          expect(got).toBe(ref.get(key));
          if (ref.has(key)) touch(key);
        }
        expect(lru.size()).toBe(ref.size);
        expect(lru.size()).toBeLessThanOrEqual(cap);
      }
    });

    holds(tuple(floatGen, floatGen), ([size, ratio]) => {
      const px = avatarPixelSize(size, ratio);
      expect(Number.isInteger(px) && px >= 1 && px <= MAX_AVATAR_BITMAP_PX).toBe(true);
    });

    const xmlGen = oneOf(
      pick([
        '<svg viewBox="0 0 100 100"><rect width="5" height="5"/></svg>',
        "<svg width='12' height='12' viewBox='0 0 100 100'><rect width='5' height='5'/></svg>",
        '<svg width="44" height="44" xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>',
      ] as const),
    );
    holds(tuple(xmlGen, int(8, 600), int(8, 600)), ([xml, a, b]) => {
      const once = withSvgDimensions(xml, a);
      const twice = withSvgDimensions(once, b);
      expect(twice).toBe(withSvgDimensions(xml, b));
      expect(withSvgDimensions(twice, b)).toBe(twice);
      expect(twice).toContain(`<svg width="${avatarPixelSize(b, 1)}" height="${avatarPixelSize(b, 1)}"`);
    });

    // Rasterize memoization across instances sharing a key.
    let draws = 0;
    setAvatarRasterizer(() => {
      draws += 1;
      return "AA==";
    });
    const spec = kitFaceSpec(botDoAgente({ handle: "rosa", name: "Rosa" }));
    const key = avatarBitmapKey(spec, "ok", 96, true);
    rasterizeBotAvatarUri(key, "<svg viewBox='0 0 100 100'/>", 96);
    rasterizeBotAvatarUri(key, "<svg viewBox='0 0 100 100'/>", 96);
    expect(draws).toBe(1);
    expect(avatarBitmapCount()).toBe(1);
  });

  test("Sheet sheetDrag: finite, identity down, strictly monotonic bounded resistance up", () => {
    const sheetDrag = loadSheetDrag();
    holds(tuple(floatGen, floatGen), ([a, b]) => {
      const ra = sheetDrag(a);
      expect(Number.isFinite(ra)).toBe(true);
      if (Number.isFinite(a)) {
        if (a >= 0) expect(ra).toBe(a);
        else expect(ra < 0 && ra > -28).toBe(true);
      } else {
        expect(ra).toBe(0);
      }
      if (Number.isFinite(a) && Number.isFinite(b) && a <= b) {
        expect(sheetDrag(b)).toBeGreaterThanOrEqual(ra);
      }
    });
  });

  test("design-logic: traversal-free file names, magic-byte sniffing, extension idempotence, and availability exhaustiveness", () => {
    const dirtyTitle = oneOf(
      string({ max: 160 }),
      pick(["../etc/passwd", 'a\\b:c*?"<>|\u0000x', "...", " . ", "Arte\nFinal / v2", "🔥 Carrossel 🔥"] as const),
    );
    const extGen = pick(["png", "jpg", "webp"] as const);

    holds(tuple(dirtyTitle, int(1, 20), int(1, 10), int(1, 10), extGen), ([title, ver, slide, total, ext]) => {
      const files = [
        { name: designDownloadFileName(title, ver, slide, total, ext), ext },
        { name: designZipFileName(title, ver), ext: "zip" },
        { name: videoDownloadFileName(title, ver, "mp4"), ext: "mp4" },
      ];
      for (const f of files) {
        expect(f.name.length).toBeGreaterThan(0);
        expect(f.name.length).toBeLessThanOrEqual(120);
        expect(f.name.includes("/") || f.name.includes("\\")).toBe(false);
        expect(f.name.startsWith(".")).toBe(false);
        expect(/\p{Cc}/u.test(f.name)).toBe(false);
        expect(f.name.endsWith(`.${f.ext}`)).toBe(true);
      }
      const firstFile = files[0];
      if (firstFile) {
        const replaced = replaceFileExtension(firstFile.name, ext);
        expect(replaceFileExtension(replaced, ext)).toBe(replaced);
      }
    });

    const tailGen = array(int(0, 255), { max: 16 });
    holds(tailGen, (tail) => {
      expect(sniffImageFormat(new Uint8Array([0xff, 0xd8, 0xff, ...tail]))).toEqual({ ext: "jpg", mime: "image/jpeg" });
      expect(
        sniffImageFormat(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, ...tail])),
      ).toEqual({ ext: "webp", mime: "image/webp" });
      expect(sniffImageFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...tail]))).toEqual({
        ext: "png",
        mime: "image/png",
      });
    });

    const slideStates = exhaust(
      product(["none", "empty", "one", "two"] as const, [0, 1, 2] as const, [false, true] as const),
      ([pagesKind, slide, missingSlide]) => {
        const version =
          pagesKind === "none"
            ? undefined
            : {
                pages: pagesKind === "empty" ? [] : pagesKind === "one" ? ["a"] : ["a", "b"],
                missingPages: missingSlide ? [1] : [],
              };
        const canSlide = canDownloadDesignSlide(version, slide);
        const canZip = canDownloadDesignZip(version);
        if (!version || slide < 1 || slide > version.pages.length || version.missingPages.includes(slide)) {
          expect(canSlide).toBe(false);
        } else {
          expect(canSlide).toBe(true);
        }
        if (canZip) expect(version && version.pages.length > 1).toBe(true);
      },
    );
    expect(slideStates).toBe(24);
  });

  test("with-android-performance config transforms are strictly idempotent f(f(x)) === f(x)", () => {
    const perf = require("../plugins/with-android-performance") as {
      withPerfGradleProperties: (items: Array<{ type: string; key: string; value: string }>) => Array<{
        type: string;
        key: string;
        value: string;
      }>;
      withHardwareAcceleratedManifest: (m: { manifest: { application: Array<{ $?: Record<string, string> }> } }) => {
        manifest: { application: Array<{ $?: Record<string, string> }> };
      };
      withPerfProguardRules: (text: string) => string;
    };

    const propItem = record({
      type: constPick("property"),
      key: pick(["org.gradle.jvmargs", "android.enableMinifyInReleaseBuilds", "custom.flag"] as const),
      value: pick(["false", "true", "-Xmx2g"] as const),
    });
    holds(tuple(array(propItem, { max: 8 }), string({ max: 60 })), ([items, proguard]) => {
      const g1 = perf.withPerfGradleProperties(items);
      const g2 = perf.withPerfGradleProperties(g1);
      expect(g2).toEqual(g1);

      const m1 = perf.withHardwareAcceleratedManifest({
        manifest: { application: [{ $: { "android:name": ".MainApplication" } }] },
      });
      const m2 = perf.withHardwareAcceleratedManifest(structuredClone(m1));
      expect(m2).toEqual(m1);

      const p1 = perf.withPerfProguardRules(proguard);
      const p2 = perf.withPerfProguardRules(p1);
      expect(p2).toBe(p1);
    });
  });
});

function constPick(val: string): Gen<string> {
  return pick([val]);
}

describe("mechanical architecture & Android RAM/CPU invariant guards", () => {
  test("i18n feature & mobile locale maps have zero static ./locales/ imports and use lazy getters", () => {
    const localesSrc = src("features/i18n/locales.ts");
    const mergeSrc = src("i18n/merge.ts");

    expect(localesSrc).not.toMatch(/import\s+[^;]+\s+from\s+["']\.\/(locales|keys)/);
    expect(mergeSrc).not.toMatch(/import\s+[^;]+\s+from\s+["']\.\/(locales|keys)/);
    // A fresh module graph distinguishes a lazy getter from an already populated cache.
    const check = Bun.spawnSync({
      cwd: join(import.meta.dir, ".."),
      cmd: [
        process.execPath,
        "-e",
        `
        import {phoneBundles} from "./src/i18n/merge";
        const files=()=>Object.keys(require.cache).filter(p=>p.includes("/i18n/")&&p.endsWith(".json"));
        const initial=files();
        void phoneBundles.fr.translation.mobile;
        console.log(JSON.stringify([initial,files().map(path=>path.split("/i18n/").at(-1)).sort()]));
      `,
      ],
    });
    expect(check.exitCode).toBe(0);
    expect(JSON.parse(check.stdout.toString())).toEqual([
      [],
      ["locales/fr.json", "locales/fr.json", "src/locales/fr.json"],
    ]);

    for (const code of LOCALE_CODES) {
      expect(typeof Object.getOwnPropertyDescriptor(FEATURES, code)?.get).toBe("function");
      expect(typeof Object.getOwnPropertyDescriptor(MOBILE, code)?.get).toBe("function");
    }
  });

  test("all avatar components use expo-image cleanly without react-native Image, and GroupPhoto resets failed state", () => {
    for (const rel of [
      "agent/AgentAvatar.tsx",
      "agent/PersonAvatar.tsx",
      "features/shared/OrgAvatar.tsx",
      "features/shared/GroupPhoto.tsx",
    ]) {
      const code = src(rel);
      expect({ rel, expoImage: code.includes('import { Image } from "expo-image"') }).toEqual({ rel, expoImage: true });
      expect({ rel, rnImage: /import\s*\{[^}]*\bImage\b[^}]*\}\s*from\s*"react-native"/.test(code) }).toEqual({
        rel,
        rnImage: false,
      });
      expect({ rel, cachePolicy: code.includes('cachePolicy="memory-disk"') }).toEqual({ rel, cachePolicy: true });
      expect({ rel, recyclingKey: code.includes("recyclingKey=") }).toEqual({ rel, recyclingKey: true });
      expect({ rel, transition: code.includes("transition={0}") }).toEqual({ rel, transition: true });
    }
    const person = src("agent/PersonAvatar.tsx");
    expect(person).not.toContain("StyleSheet.absoluteFill");
    expect(person).toContain("width: size, height: size");
    const group = src("features/shared/GroupPhoto.tsx");
    expect(group).toContain("setFailed(false)");
  });

  test("DesignReview prefetches slides to disk only, avoiding unresized full-res memory cache pressure", () => {
    const dr = src("features/review/DesignReview.tsx");
    expect(dr).not.toMatch(/Image\.prefetch\([^)]*cachePolicy:\s*"memory-disk"/);
    expect(dr).toMatch(/Image\.prefetch\([^)]*cachePolicy:\s*"disk"/);
  });

  test("every Skia.Surface.Make allocation site disposes its native Skia handles", () => {
    for (const rel of [
      "agent/BotVivoMobile.tsx",
      "ui/tabIcons.ts",
      "features/live-activity/face.ts",
      "ui/motion/DougWalkStage.tsx",
      "ui/motion/PullDoug.tsx",
    ]) {
      const code = src(rel);
      expect({ rel, surface: code.includes("Skia.Surface.Make") }).toEqual({ rel, surface: true });
      expect({ rel, dispose: code.includes(".dispose()") }).toEqual({ rel, dispose: true });
    }
    const bot = src("agent/BotVivoMobile.tsx");
    expect(bot).toContain('const scopeId = Platform.OS === "web" ? id : "n"');
  });

  test("AppProviders clears image/bitmap caches on Android background, tabs are lazy+frozen, and SwipeBackHost recovers interrupted timings", () => {
    const providers = src("providers/AppProviders.tsx");
    expect(providers).toContain("ExpoImage.clearMemoryCache()");
    expect(providers).toContain("clearAvatarBitmaps()");
    expect(providers).toContain('Platform.OS === "android"');

    const androidTabs = mobileFile("app/(app)/(tabs)/_layout.android.tsx");
    expect(androidTabs).toContain("lazy: true");
    expect(androidTabs).toContain("freezeOnBlur: true");

    const swipeBack = src("ui/android/SwipeBackHost.tsx");
    expect(swipeBack).toContain("fired.value = false;");
    expect(swipeBack).toContain("tx.value = 0;");
    expect(swipeBack).toContain("tx.value = light");
  });
});
