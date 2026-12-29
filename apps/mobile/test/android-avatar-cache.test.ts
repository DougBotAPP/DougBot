import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kitFaceSpec, kitSvg } from "@dougbot/ui/brand/bot-kit";
import {
  avatarBitmapCount,
  avatarBitmapKey,
  avatarPixelSize,
  cachedAvatarSource,
  clearAvatarBitmaps,
  createLruCache,
  MAX_AVATAR_BITMAP_CACHE,
  MAX_AVATAR_BITMAP_PX,
  peekBotAvatarUri,
  rasterizeBotAvatarUri,
  setAvatarRasterizer,
  withSvgDimensions,
} from "../src/agent/bot-bitmap-cache";
import { botDoAgente } from "../src/brand/bots";

const src = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");

afterEach(() => {
  setAvatarRasterizer(null);
  clearAvatarBitmaps();
});

describe("createLruCache", () => {
  test("drops the least recently used entry past the limit", () => {
    const c = createLruCache<string, number>(2);
    c.set("a", 1);
    c.set("b", 2);
    expect(c.get("a")).toBe(1); // a is now the newest
    c.set("c", 3);
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe(1);
    expect(c.get("c")).toBe(3);
    expect(c.size()).toBe(2);
  });

  test("a rewrite refreshes the entry; clear empties it", () => {
    const c = createLruCache<string, number>(2);
    c.set("a", 1);
    c.set("b", 2);
    c.set("a", 10);
    c.set("c", 3);
    expect(c.get("a")).toBe(10);
    expect(c.get("b")).toBeUndefined();
    c.clear();
    expect(c.size()).toBe(0);
  });

  test("a bad limit keeps one entry", () => {
    const c = createLruCache<string, number>(Number.NaN);
    c.set("a", 1);
    c.set("b", 2);
    expect(c.size()).toBe(1);
    expect(c.get("b")).toBe(2);
  });

  test("the shared limit is 128", () => {
    expect(MAX_AVATAR_BITMAP_CACHE).toBe(128);
  });
});

describe("avatarPixelSize", () => {
  test("points times the ratio, rounded", () => {
    expect(avatarPixelSize(32, 3)).toBe(96);
    expect(avatarPixelSize(18, 2.625)).toBe(47);
  });

  test("clamped to 1..MAX and safe on bad input", () => {
    expect(avatarPixelSize(0, 3)).toBe(1);
    expect(avatarPixelSize(-5, 3)).toBe(1);
    expect(avatarPixelSize(Number.NaN, 3)).toBe(1);
    expect(avatarPixelSize(32, Number.NaN)).toBe(32);
    expect(avatarPixelSize(32, Number.POSITIVE_INFINITY)).toBe(32);
    expect(avatarPixelSize(Number.POSITIVE_INFINITY, 3)).toBe(1);
    expect(avatarPixelSize(400, 3)).toBe(MAX_AVATAR_BITMAP_PX);
    expect(Number.isInteger(avatarPixelSize(33.3, 1.7))).toBe(true);
  });
});

describe("avatarBitmapKey", () => {
  const spec = kitFaceSpec(botDoAgente({ handle: "rosa", name: "Rosa" }));
  const other = kitFaceSpec(botDoAgente({ handle: "pedro", name: "Pedro" }));

  test("the same bot gives the same key whatever the component's id", () => {
    const a = avatarBitmapKey(spec, "ok", 96, true);
    const b = avatarBitmapKey(spec, "ok", 96, true);
    expect(a).toBe(b);
    // The SVG differs per instance (gradient ids), the key doesn't.
    expect(kitSvg(spec, { estado: "ok", size: 32, claro: true, id: "k1" })).not.toBe(
      kitSvg(spec, { estado: "ok", size: 32, claro: true, id: "k2" }),
    );
    expect(a).not.toContain("k1");
  });

  test("changes with what the bitmap shows", () => {
    const base = avatarBitmapKey(spec, "ok", 96, true);
    expect(avatarBitmapKey(spec, "dormindo", 96, true)).not.toBe(base);
    expect(avatarBitmapKey(spec, "ok", 48, true)).not.toBe(base);
    expect(avatarBitmapKey(spec, "ok", 96, false)).not.toBe(base);
    expect(avatarBitmapKey(spec, "ok", 96, true, true)).not.toBe(base);
    expect(avatarBitmapKey(other, "ok", 96, true)).not.toBe(base);
  });
});

describe("withSvgDimensions", () => {
  test("adds width and height to a root without them", () => {
    const out = withSvgDimensions('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g/></svg>', 96);
    expect(out.startsWith('<svg width="96" height="96" xmlns=')).toBe(true);
    expect(out).toContain('viewBox="0 0 100 100"');
  });

  test("replaces existing ones on the root only", () => {
    const out = withSvgDimensions(
      '<svg width="24" height="24" viewBox="0 0 24 24"><rect width="5" height="5"/></svg>',
      72,
    );
    expect(out).toBe('<svg width="72" height="72" viewBox="0 0 24 24"><rect width="5" height="5"/></svg>');
  });

  test("works on the kit's own SVG", () => {
    const spec = kitFaceSpec(botDoAgente({ handle: "rosa", name: "Rosa" }));
    const out = withSvgDimensions(kitSvg(spec, { estado: "ok", size: 32, claro: true, id: "k1" }), 96);
    expect(out.match(/^<svg[^>]*>/)?.[0]).toContain('width="96" height="96"');
  });
});

describe("rasterizeBotAvatarUri", () => {
  const xml = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>';

  test("null without Skia (as in these tests)", () => {
    expect(rasterizeBotAvatarUri("k", xml, 96)).toBeNull();
    expect(avatarBitmapCount()).toBe(0);
  });

  test("null when Skia throws or draws nothing, remembered once", () => {
    let calls = 0;
    setAvatarRasterizer(() => {
      calls++;
      throw new Error("no surface");
    });
    expect(rasterizeBotAvatarUri("k", xml, 96)).toBeNull();
    expect(rasterizeBotAvatarUri("k", xml, 96)).toBeNull();
    expect(calls).toBe(1);
    setAvatarRasterizer(() => null);
    expect(rasterizeBotAvatarUri("k", xml, 96)).toBeNull();
  });

  test("draws once per key at the given size and returns a PNG data URI", () => {
    const seen: Array<{ xml: string; px: number }> = [];
    setAvatarRasterizer((x, px) => {
      seen.push({ xml: x, px });
      return "iVBORw0KGgo=";
    });
    const a = rasterizeBotAvatarUri("rosa|96", xml, 96);
    const b = rasterizeBotAvatarUri("rosa|96", '<svg viewBox="0 0 100 100"><g id="other"/></svg>', 96);
    expect(a).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(b).toBe(a);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.px).toBe(96);
    expect(seen[0]?.xml).toContain('width="96" height="96"');
  });

  test("keeps at most MAX_AVATAR_BITMAP_CACHE bitmaps", () => {
    setAvatarRasterizer(() => "AA==");
    for (let i = 0; i < MAX_AVATAR_BITMAP_CACHE + 20; i++) rasterizeBotAvatarUri(`k${i}`, xml, 32);
    expect(avatarBitmapCount()).toBe(MAX_AVATAR_BITMAP_CACHE);
  });

  test("peekBotAvatarUri reads hits without drawing, and cachedAvatarSource keeps object identity until cleared", () => {
    setAvatarRasterizer(() => "AA==");
    expect(peekBotAvatarUri("peek-1")).toBeUndefined();
    const uri = rasterizeBotAvatarUri("peek-1", xml, 48);
    expect(uri).toBe("data:image/png;base64,AA==");
    if (!uri) throw new Error("expected bitmap uri");
    expect(peekBotAvatarUri("peek-1")).toBe(uri);
    const srcA = cachedAvatarSource(uri);
    const srcB = cachedAvatarSource(uri);
    expect(srcA).toBe(srcB);
    clearAvatarBitmaps();
    expect(peekBotAvatarUri("peek-1")).toBeUndefined();
    expect(cachedAvatarSource(uri)).not.toBe(srcA);
  });
});

describe("BotVivoMobile on native (iOS and Android)", () => {
  const file = src("agent/BotVivoMobile.tsx");

  test("a still avatar renders one native ExpoImage with zero fade and peeks cache before SVG generation on both iOS and Android", () => {
    expect(file).toContain('from "expo-image"');
    expect(file).toContain('Platform.OS !== "web"');
    expect(file).toContain('if (Platform.OS === "web" || specs.length === 0) return () => undefined;');
    expect(file).toContain("avatarPixelSize(size, PixelRatio.get())");
    expect(file).toContain("avatarBitmapKey(spec, estado, px, claro, chapado)");
    expect(file).toContain("peekBotAvatarUri(bitmapKey)");
    expect(file).toContain("rasterizeBotAvatarUri(bitmapKey, xml, px)");
    expect(file.indexOf("peekBotAvatarUri(bitmapKey)")).toBeLessThan(
      file.indexOf("cachedKitSvg(spec, estado, size, claro, id, chapado)"),
    );
    expect(file).toMatch(/<ExpoImage[\s\S]*source=\{cachedAvatarSource\(uri\)\}[\s\S]*recyclingKey=\{bitmapKey\}/);
    expect(file).toContain('cachePolicy="memory"');
    expect(file).toContain("transition={0}");
    expect(file).not.toContain("fadeDuration");
    expect(file).toContain("setAvatarRasterizer(");
    expect(file).toContain("<SvgXml xml={xml} width={size} height={size} />");
  });
});
