import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { KitFaceSpec } from "@dougbot/ui/brand/bot-kit";
import {
  avatarBitmapKey,
  avatarCacheFileName,
  avatarLocalPath,
  clearAvatarBitmaps,
  peekOrDiskBotAvatarUri,
  rasterizeBotAvatarUri,
  setAvatarByteRasterizer,
  setAvatarFileBackend,
  setAvatarRasterizer,
} from "../src/agent/bot-bitmap-cache";
import {
  cssColorToArgb,
  isEligibleForNativeChatRow,
  nativeRowHeight,
  nativeRowTextScales,
  personInitials,
} from "../src/features/chats/native-row-logic";

const root = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

function bodyOf(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  let open = -1;
  for (let i = start; i < source.length; i++) {
    if (source[i] === "{") {
      if (depth === 0) open = i;
      depth++;
    } else if (source[i] === "}") {
      depth--;
      if (depth === 0 && open > -1) return source.slice(open + 1, i);
    }
  }
  throw new Error(`Unclosed body for ${signature}`);
}

describe("Build 44 native boot, font bundling, disk avatar cache, and zero-alloc native chat row", () => {
  afterEach(() => {
    setAvatarRasterizer(null);
    setAvatarByteRasterizer(null);
    setAvatarFileBackend(null);
    clearAvatarBitmaps();
  });

  test("a row's time is in the code face, as the rows drawn in JavaScript have it", () => {
    const view = read(
      "modules/android-chat-row/android/src/main/java/app/dougbot/androidchatrow/AndroidChatRowView.kt",
    );
    expect(view).toContain("timePaint.typeface = if (unread) fontMonoMedium else fontMono");
  });

  test("app.config.ts bundles all 9 DB_FONTES TTF files via expo-font and native fonts.ts resolves synchronously on Frame 0", () => {
    const config = read("app.config.ts");
    expect(config).toContain('["expo-font", { fonts: NATIVE_FONTS }]');
    for (const file of [
      "Manrope_800ExtraBold.ttf",
      "Manrope_700Bold.ttf",
      "Manrope_500Medium.ttf",
      "Inter_400Regular.ttf",
      "Inter_500Medium.ttf",
      "Inter_600SemiBold.ttf",
      "Inter_700Bold.ttf",
      "JetBrainsMono_400Regular.ttf",
      "JetBrainsMono_500Medium.ttf",
    ]) {
      expect(config).toContain(file);
    }
    expect(config).not.toContain("./${path.relative");

    // Native (iOS & Android): Frame-0 synchronous return true with zero .ttf / @expo-google-fonts imports.
    const fonts = read("src/providers/fonts.ts");
    expect(fonts).toContain("return true;");
    expect(fonts).not.toContain("@expo-google-fonts/");
    expect(fonts).not.toContain("useFonts");

    // Web keeps JS font loading via fonts.web.ts.
    const fontsWeb = read("src/providers/fonts.web.ts");
    expect(fontsWeb).toContain("useFonts(FONT_MAP)");
    expect(fontsWeb).toContain("@expo-google-fonts/manrope/800ExtraBold");
    expect(fontsWeb).toContain("@expo-google-fonts/inter/400Regular");
    expect(fontsWeb).toContain("@expo-google-fonts/jetbrains-mono/400Regular");

    // Tokens select PostScript names on iOS and keep exact file stems on Android/web/tests.
    const tokens = read("src/brand/tokens.ts");
    expect(tokens).toContain("DB_FONTES_IOS");
    expect(tokens).toContain("Manrope-ExtraBold");
    expect(tokens).toContain("Inter-Regular");
    expect(tokens).toContain("JetBrainsMono-Regular");
  });

  test("cold start hydrates snapshot & org synchronously, preserves session queries, and defers idle work past 5s window", () => {
    const storage = read("src/lib/storage.ts");
    expect(storage).toContain("export const cachedSecureStore");

    const auth = read("src/lib/auth.ts");
    expect(auth).toContain("storage: cachedSecureStore");

    const snapshot = read("src/lib/snapshot.ts");
    expect(snapshot).toContain("export function readSnapshotSync(");
    expect(snapshot).toContain("f.textSync()");

    const appProviders = read("src/providers/AppProviders.tsx");
    expect(appProviders).toContain("readSnapshotSync(server)");
    expect(appProviders).toContain("snapshot.restoreSaved(saved)");
    expect(appProviders).toContain("const REVALIDATE_RESTORED_MS = 8_000;");

    const session = read("src/providers/session.tsx");
    expect(session).toContain("if (!answered && !signedIn) return;");
    expect(session).toContain("if (transitionedFromSignedOut) void queryClient.invalidateQueries();");

    const org = read("src/providers/org.tsx");
    expect(org).toContain("readValueSync(orgValueName(server))");

    const splash = read("src/features/launch/LaunchSplash.tsx");
    expect(splash).toContain('reduced ? null : getVidroEffect("vidro-orb"');
    expect(splash).toContain('Platform.OS === "android" && reduced');
  });

  test("AndroidStageView pre-renders radial glows onto reusable 128x256 bitmap with zero onDraw allocations", () => {
    const view = read("modules/android-stage/android/src/main/java/app/dougbot/androidstage/AndroidStageView.kt");
    expect(view).toContain("BITMAP_W = 128");
    expect(view).toContain("BITMAP_H = 256");
    expect(view).toContain("stageBitmap");
    const draw = bodyOf(view, "override fun onDraw(canvas: Canvas)");
    expect(draw).toContain("canvas.drawBitmap(bmp, null, dstRect, blitPaint)");
    for (const allocation of [/\bPaint\(/, /\bRectF?\(/, /\bMatrix\(/, /\bRadialGradient\(/]) {
      expect(draw).not.toMatch(allocation);
    }
  });

  test("bot-bitmap-cache persists encoded PNGs via AvatarFileBackend and hits disk without invoking Skia", () => {
    const spec: KitFaceSpec = {
      nome: "Doug",
      cor: "#9CFA05",
      tipo: "cabeca",
      olho: "padrao",
      acessorio: null,
      corpo: { d: "M0 0h10v10z" },
    };
    const key = avatarBitmapKey(spec, "ok", 112, false);
    const fname = avatarCacheFileName(key);
    expect(fname).toMatch(/^bot-v1-[0-9a-f]{16}\.png$/);
    expect(avatarLocalPath("file:///data/cache/bot.png")).toBe("/data/cache/bot.png");
    expect(avatarLocalPath("/data/cache/bot.png")).toBe("/data/cache/bot.png");
    expect(avatarLocalPath("data:image/png;base64,abc")).toBeNull();

    const disk = new Map<string, Uint8Array>();
    let drawCalls = 0;
    setAvatarFileBackend({
      readUri: (name) => (disk.has(name) ? `file:///cache/${name}` : null),
      writePng: (name, bytes) => {
        disk.set(name, bytes);
        return `file:///cache/${name}`;
      },
    });
    setAvatarByteRasterizer(() => {
      drawCalls++;
      return new Uint8Array([137, 80, 78, 71]);
    });

    const first = rasterizeBotAvatarUri(key, "<svg viewBox='0 0 10 10'/>", 112);
    expect(first).toBe(`file:///cache/${fname}`);
    expect(drawCalls).toBe(1);
    expect(disk.has(fname)).toBe(true);

    // Clear in-memory LRU (simulating cold app restart) — next read hits disk with zero rasterization.
    clearAvatarBitmaps();
    expect(peekOrDiskBotAvatarUri(key)).toBe(`file:///cache/${fname}`);
    expect(drawCalls).toBe(1);
  });

  test("native-row-logic pure color, typography scaling, height, initials, and eligibility rules", () => {
    expect(cssColorToArgb("#9CFA05")).toBe(0xff9cfa05 | 0);
    expect(cssColorToArgb("#abc")).toBe(0xffaabbcc | 0);
    expect(cssColorToArgb("transparent")).toBe(0);
    expect(cssColorToArgb("rgba(255, 255, 255, 0.08)")).toBe((20 << 24) | 0xffffff | 0);

    const scales = nativeRowTextScales(1.5, 1.2);
    expect(scales.convoScale).toBeCloseTo(1.8, 5);
    expect(scales.chromeScale).toBeCloseTo(1.56, 5);

    expect(nativeRowHeight({ shape: "group", hasOver: false, convoScale: 1 })).toBe(62);
    expect(nativeRowHeight({ shape: "group", hasOver: true, convoScale: 1 })).toBe(80);
    expect(nativeRowHeight({ shape: "group", hasOver: false, convoScale: 1.5 })).toBe(84);
    // An agent or a person: one line, two (as a group) once the text is too large for one.
    expect(nativeRowHeight({ shape: "direct", hasOver: false, convoScale: 1 })).toBe(50);
    expect(nativeRowHeight({ shape: "stacked", hasOver: false, convoScale: 1.5 })).toBe(84);

    expect(personInitials("Ada Lovelace")).toBe("AL");
    expect(personInitials("Doug")).toBe("DO");
    expect(personInitials("   ")).toBe("?");

    expect(
      isEligibleForNativeChatRow({
        os: "android",
        nativeLinked: true,
        hasLivingAgentFace: false,
        isChannelPairWithoutPhoto: false,
      }),
    ).toBe(true);
    expect(
      isEligibleForNativeChatRow({
        os: "ios",
        nativeLinked: true,
        hasLivingAgentFace: false,
        isChannelPairWithoutPhoto: false,
      }),
    ).toBe(false);
    expect(
      isEligibleForNativeChatRow({
        os: "android",
        nativeLinked: true,
        hasLivingAgentFace: true,
        isChannelPairWithoutPhoto: false,
      }),
    ).toBe(false);
    expect(
      isEligibleForNativeChatRow({
        os: "android",
        nativeLinked: true,
        hasLivingAgentFace: false,
        isChannelPairWithoutPhoto: true,
      }),
    ).toBe(false);
  });

  test("AndroidChatRow module has Material ripple, native asset fonts, and zero allocations in onDraw", () => {
    const mod = read(
      "modules/android-chat-row/android/src/main/java/app/dougbot/androidchatrow/AndroidChatRowModule.kt",
    );
    expect(mod).toContain('Name("AndroidChatRow")');
    expect(mod).toContain('Events("onRowPress", "onRowPressIn", "onRowLongPress", "onRowActionPress")');

    const view = read(
      "modules/android-chat-row/android/src/main/java/app/dougbot/androidchatrow/AndroidChatRowView.kt",
    );
    expect(view).toContain("RippleDrawable(");
    expect(view).toContain('Typeface.createFromAsset(context.assets, "fonts/$fileName")');
    expect(view).toContain("LruCache<String, Bitmap>");
    const draw = bodyOf(view, "override fun onDraw(canvas: Canvas)");
    for (const allocation of [
      /\bPaint\(/,
      /\bRectF?\(/,
      /\bPath\(/,
      /\bLinearGradient\(/,
      /\bMatrix\(/,
      /\bintArrayOf\(/,
      /\bfloatArrayOf\(/,
    ]) {
      expect(draw).not.toMatch(allocation);
    }

    const bridge = read("src/ui/android/NativeChatRow.ts");
    expect(bridge).toContain('if (Platform.OS !== "android") return null;');
    expect(bridge).toContain('requireOptionalNativeModule("AndroidChatRow")');
  });

  test("Text variant styles and useWhen short timestamps are cached", () => {
    const text = read("src/ui/Text.tsx");
    expect(text).toContain("const VARIANT_CACHE:");
    expect(text).toContain("style == null ? undefined");

    const hooks = read("src/features/shared/hooks.ts");
    const useWhenBody = bodyOf(hooks, "export function useWhen()");
    expect(useWhenBody).toContain("const formats = whenFormatsOf(locale);");
    expect(useWhenBody).not.toContain("new Intl.DateTimeFormat");
    expect(useWhenBody).toContain("shortCache");
  });
});
