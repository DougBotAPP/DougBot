import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { formatInt as clientFormatInt } from "@dougbot/client/lib/format";
import * as serverChoice from "../src/lib/server-choice";
import * as tabGlyphs from "../src/ui/tabGlyphs";
import { countBadge, countStyle, weights } from "../src/ui/type-scale";

const MOBILE = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(MOBILE, rel), "utf8");
const fromApp = createRequire(join(MOBILE, "package.json"));
const expoPreset = fromApp.resolve("babel-preset-expo");
const fromExpoPreset = createRequire(expoPreset);
const babel = fromExpoPreset("@babel/core") as {
  transformSync(code: string, options: Record<string, unknown>): { code: string };
};

function requireBabelRuntime(id: string): unknown {
  if (!id.startsWith("@babel/runtime/")) throw new Error(`unexpected require: ${id}`);
  try {
    return fromApp(id);
  } catch {
    return fromExpoPreset(id);
  }
}

function toCjs(code: string, filename = "snippet.ts"): string {
  return babel.transformSync(code, {
    filename,
    babelrc: false,
    configFile: false,
    presets: [[expoPreset, {}]],
    caller: { name: "metro", bundler: "metro", platform: "ios", isDev: false },
  }).code;
}

/** Loads a standalone exported function from a TSX/TS source file without pulling in react-native. */
function liftFunction<T>(rel: string, name: string, preamble = ""): T {
  const src = read(rel);
  const start = src.indexOf(`export function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  // Advance past the parameter list `(...)` and optional return type annotation to the body's opening `{`.
  let paren = 0;
  let i = src.indexOf("(", start);
  for (; i < src.length; i++) {
    if (src[i] === "(") paren++;
    else if (src[i] === ")") {
      paren--;
      if (paren === 0) break;
    }
  }
  let bodyStart = i + 1;
  let typeBraces = 0;
  for (; bodyStart < src.length; bodyStart++) {
    const ch = src[bodyStart];
    if (ch === "{") {
      // A `{` directly after `)` or after a top-level return type starts the function body when followed by newline.
      if (typeBraces === 0 && (src[bodyStart + 1] === "\n" || src[bodyStart + 1] === "\r")) break;
      typeBraces++;
    } else if (ch === "}") {
      typeBraces--;
    }
  }
  let depth = 0;
  let end = -1;
  for (let j = bodyStart; j < src.length; j++) {
    const ch = src[j];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        end = j + 1;
        break;
      }
    }
  }
  expect(end).toBeGreaterThan(start);
  const fnSrc = src.slice(start, end).replace(/^export /, "");
  const js = toCjs(`${preamble}\n${fnSrc}\nexport default ${name};`);
  const mod = { exports: {} as { default?: T } };
  new Function("module", "exports", "require", js)(mod, mod.exports, requireBabelRuntime);
  return mod.exports.default as T;
}

describe("Count & type-scale caching", () => {
  test("countStyle and countBadge return stable cached references and share TABULAR fontVariant", () => {
    const s1 = countStyle(14);
    const s2 = countStyle(14, weights.semibold);
    const s3 = countStyle(12, weights.medium);
    expect(s1).toBe(s2);
    expect(s1).not.toBe(s3);
    expect(s1.fontVariant).toBe(s3.fontVariant);
    expect(s1.fontVariant).toEqual(["tabular-nums"]);

    const b1 = countBadge(14);
    const b2 = countBadge(14);
    const b3 = countBadge(10);
    expect(b1).toBe(b2);
    expect(b1.box).toBe(b2.box);
    expect(b1.text).toBe(b2.text);
    expect(b1).not.toBe(b3);
  });

  test("Count.formatInt is bit-identical to @dougbot/client formatInt and caches Intl.NumberFormat per locale", () => {
    const formatInt = liftFunction<(locale: string, value: number) => string>(
      "src/ui/Count.tsx",
      "formatInt",
      "const intFormatCache = new Map();",
    );
    const locales = ["pt-BR", "en-US", "de-DE", "ar-EG", "fa-IR", "en-u-nu-arab"];
    const values = [0, -0, 1, 7, 42, 99, 999, 1000, 1284, 999_999, -1, -1284, 12.6, 12.4];

    for (const locale of locales) {
      for (const value of values) {
        expect(formatInt(locale, value)).toBe(clientFormatInt(locale, value));
      }
    }

    // Verify Intl.NumberFormat is constructed once per unseen locale across thousands of calls.
    const OriginalNF = Intl.NumberFormat;
    let constructs = 0;
    const TrackedNF = function (this: unknown, ...args: ConstructorParameters<typeof Intl.NumberFormat>) {
      constructs++;
      return new OriginalNF(...args);
    } as unknown as typeof Intl.NumberFormat;
    TrackedNF.prototype = OriginalNF.prototype;
    TrackedNF.supportedLocalesOf = OriginalNF.supportedLocalesOf.bind(OriginalNF);

    const freshFormatInt = liftFunction<(locale: string, value: number) => string>(
      "src/ui/Count.tsx",
      "formatInt",
      "const intFormatCache = new Map();",
    );
    Object.defineProperty(Intl, "NumberFormat", { value: TrackedNF, configurable: true, writable: true });
    try {
      for (let i = 0; i < 2000; i++) {
        freshFormatInt("pt-BR", i);
        freshFormatInt("en-US", i);
      }
      expect(constructs).toBe(2);
    } finally {
      Object.defineProperty(Intl, "NumberFormat", { value: OriginalNF, configurable: true, writable: true });
    }
  });
});

describe("lib/server.ts cold-boot IPC & stable store subscriptions", () => {
  test("defers ACCOUNTS Keychain/Keystore sync read until first account access and hoists subscribe callbacks", () => {
    const src = read("src/lib/server.ts");
    const js = toCjs(src);
    const readCalls: string[] = [];
    const writeCalls: Array<[string, string]> = [];
    const storeValues: Record<string, string> = {
      server: "https://chat.example.com",
      servers: JSON.stringify(["https://chat.example.com"]),
      "session-prefixes": JSON.stringify({ "https://chat.example.com": "app" }),
      "place-accounts": JSON.stringify({
        "https://chat.example.com": { id: "u1", name: "Ada", email: "ada@example.com" },
      }),
    };
    const subscribeFns: Array<unknown> = [];

    const stubRequire = (id: string) => {
      if (id === "expo-crypto") return { randomUUID: () => "uuid-1" };
      if (id === "react") {
        return {
          useSyncExternalStore: (sub: unknown, snap: () => unknown) => {
            subscribeFns.push(sub);
            return snap();
          },
        };
      }
      if (id === "@/config") {
        return { API_URL: "https://chat.example.com", APP_VARIANT: "production", STORAGE_PREFIX: "app" };
      }
      if (id === "./server-choice") return serverChoice;
      if (id === "./storage") {
        return {
          STORED: { org: "org" },
          readValueSync: (key: string) => {
            readCalls.push(key);
            return storeValues[key] ?? null;
          },
          writeValueSync: (key: string, value: string) => {
            writeCalls.push([key, value]);
            storeValues[key] = value;
          },
          writeValue: async (key: string, value: string) => {
            writeCalls.push([key, value]);
            storeValues[key] = value;
          },
        };
      }
      return requireBabelRuntime(id);
    };

    const mod = { exports: {} as Record<string, unknown> };
    new Function("module", "exports", "require", js)(mod, mod.exports, stubRequire);

    // Cold-boot evaluation performs only 3 sync reads (SERVER, SIGNED_IN, PREFIXES), never ACCOUNTS.
    expect(readCalls).toEqual(["server", "servers", "session-prefixes"]);
    expect(writeCalls).toEqual([]);

    // First placeAccounts() call lazily reads ACCOUNTS once; repeat accesses do not re-read.
    const placeAccounts = mod.exports.placeAccounts as () => Record<string, { email: string }>;
    const accountLabel = mod.exports.accountLabel as (target: string) => string | null;
    expect(placeAccounts()["https://chat.example.com"]?.email).toBe("ada@example.com");
    expect(readCalls).toEqual(["server", "servers", "session-prefixes", "place-accounts"]);
    expect(accountLabel("https://chat.example.com")).toBe("ada@example.com");
    expect(readCalls).toHaveLength(4);

    // useSignedInServers & usePlaceAccounts pass stable hoisted subscribe functions across renders.
    const useSignedInServers = mod.exports.useSignedInServers as () => string[];
    const usePlaceAccounts = mod.exports.usePlaceAccounts as () => Record<string, unknown>;
    useSignedInServers();
    useSignedInServers();
    usePlaceAccounts();
    usePlaceAccounts();
    expect(subscribeFns[0]).toBe(subscribeFns[1]);
    expect(subscribeFns[2]).toBe(subscribeFns[3]);
    expect(subscribeFns[0]).not.toBe(subscribeFns[2]);
  });
});

describe("tabIcons.ts cold-boot Skia surface reuse", () => {
  test("rasterizing a 10-glyph startup burst allocates 1 Skia.Surface, clears between draws, and disposes it", async () => {
    const src = read("src/ui/tabIcons.ts");
    const js = toCjs(src);
    let surfaceMakes = 0;
    let surfaceDisposes = 0;
    let canvasClears = 0;
    let svgDraws = 0;
    let svgDisposes = 0;
    let snapshotDisposes = 0;

    const stubRequire = (id: string) => {
      if (id === "@shopify/react-native-skia") {
        return {
          ImageFormat: { PNG: 0 },
          Skia: {
            Color: (c: string) => c,
            SVG: {
              MakeFromString: () => ({
                dispose: () => {
                  svgDisposes++;
                },
              }),
            },
            Surface: {
              Make: () => {
                surfaceMakes++;
                return {
                  getCanvas: () => ({
                    clear: () => {
                      canvasClears++;
                    },
                    drawSvg: () => {
                      svgDraws++;
                    },
                  }),
                  flush: () => {},
                  makeImageSnapshot: () => ({
                    encodeToBase64: () => "AQID",
                    dispose: () => {
                      snapshotDisposes++;
                    },
                  }),
                  dispose: () => {
                    surfaceDisposes++;
                  },
                };
              },
            },
          },
        };
      }
      if (id === "react-native") {
        return {
          PixelRatio: { get: () => 3 },
          Platform: { OS: "ios" },
        };
      }
      if (id === "./tabGlyphs") return tabGlyphs;
      return requireBabelRuntime(id);
    };

    const mod = { exports: {} as { tabGlyphFamily: { getImageSource: (name: string) => Promise<unknown> } } };
    new Function("module", "exports", "require", js)(mod, mod.exports, stubRequire);

    const keys = [
      "chat",
      "chat.selected",
      "portal",
      "portal.selected",
      "decisions",
      "decisions.selected",
      "review",
      "review.selected",
      "tools",
      "tools.selected",
    ];
    const results = await Promise.all(keys.map((k) => mod.exports.tabGlyphFamily.getImageSource(k)));
    expect(results.every((r) => r !== null)).toBe(true);
    expect(surfaceMakes).toBe(1);
    expect(canvasClears).toBe(10);
    expect(svgDraws).toBe(10);
    expect(svgDisposes).toBe(10);
    expect(snapshotDisposes).toBe(10);

    // Wait one macrotask turn so scheduled release disposes the shared scratch surface cleanly.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(surfaceDisposes).toBe(1);
  });
});

describe("wide/desk-keys.ts & usage/AgentUsageScreen.tsx pure helpers", () => {
  test("buildDeskKeys skips allocation when disabled and builds deterministic signature when active", () => {
    const buildDeskKeys = liftFunction<
      (
        enabled: boolean,
        places: readonly { route: string; label: string }[],
        listFits: boolean,
        labels: { search: string; newConversation: string; listToggle: string },
      ) => { list: { id: string; input: string; title: string }[]; sig: string } | null
    >("src/features/wide/desk-keys.ts", "buildDeskKeys");

    const places = [
      { route: "chats", label: "Conversas" },
      { route: "portal", label: "Portal" },
    ];
    const labels = { search: "Buscar", newConversation: "Nova", listToggle: "Ocultar" };

    expect(buildDeskKeys(false, places, true, labels)).toBeNull();
    const active = buildDeskKeys(true, places, true, labels);
    expect(active?.list).toEqual([
      { id: "chats", input: "1", title: "Conversas" },
      { id: "portal", input: "2", title: "Portal" },
      { id: "search", input: "k", title: "Buscar" },
      { id: "new", input: "n", title: "Nova" },
      { id: "list", input: "\\", title: "Ocultar" },
    ]);
    const active2 = buildDeskKeys(true, places, true, labels);
    expect(active?.sig).toBe(active2?.sig);
    expect(buildDeskKeys(true, places, false, labels)?.list.some((k) => k.id === "list")).toBe(false);
  });

  test("buildUsageMonthColumns matches O(N^2) days.find output across full, partial, and empty months", () => {
    const buildUsageMonthColumns = liftFunction<
      (
        month: string,
        days: readonly { date: string; tokens: Record<string, number> }[],
        tones: ReadonlyMap<string, string>,
      ) => { daysInMonth: number; columns: Array<{ key: string; parts: unknown[]; ahead?: boolean }> }
    >("src/features/usage/AgentUsageScreen.tsx", "buildUsageMonthColumns");

    const tones = new Map([
      ["plan:1", "#111111"],
      ["api", "#9CFA05"],
    ]);
    const days = Array.from({ length: 18 }, (_, i) => ({
      date: `2026-08-${String(i + 1).padStart(2, "0")}`,
      tokens: { "plan:1": (i + 1) * 1000, api: i % 2 === 0 ? 500 : 0 },
    }));

    const out = buildUsageMonthColumns("2026-08", days, tones);
    expect(out.daysInMonth).toBe(31);
    expect(out.columns).toHaveLength(31);

    // Compare against the original linear-scan reference implementation.
    const max = Math.max(1, ...days.map((d) => Object.values(d.tokens).reduce((a, b) => a + b, 0)));
    const expected = Array.from({ length: 31 }, (_, i) => {
      const date = `2026-08-${String(i + 1).padStart(2, "0")}`;
      const day = days.find((d) => d.date === date);
      if (!day) return { key: date, parts: [], ahead: true };
      return {
        key: date,
        parts: Object.entries(day.tokens).map(([key, n]) => ({
          key,
          value: (n / max) * 100,
          color: tones.get(key) ?? "#888888",
        })),
      };
    });
    expect(out.columns).toEqual(expected);

    const empty = buildUsageMonthColumns("2026-02", [], tones);
    expect(empty.daysInMonth).toBe(28);
    expect(empty.columns.every((c) => c.ahead && c.parts.length === 0)).toBe(true);
  });
});

describe("UI primitives, headers, sheets, WhatsApp, polling, and watchOS invariants", () => {
  test("GlassCard skips PressRim when static (no PressDepth context)", () => {
    const card = read("src/ui/GlassCard.tsx");
    expect(card).toContain("const pressDepth = useContext(PressDepth);");
    expect(card).toContain("simple || !pressDepth ? null : <PressRim");
  });

  test("SheenProvider and Bone skip shared values, gradients, and worklets when still; SkeletonList uses one provider", () => {
    const sheen = read("src/ui/motion/Sheen.tsx");
    expect(sheen).toContain("if (parent || reduced || paused) return <>{children}</>;");
    expect(sheen).toContain("function ActiveSheenProvider(");
    expect(sheen).toContain("if (!sweep) {");
    expect(sheen).toContain("function AnimatedBone(");

    const skeleton = read("src/ui/Skeleton.tsx");
    expect(skeleton).toContain("const SkeletonRowBody = memo(");
    const listBody = skeleton.slice(skeleton.indexOf("export const SkeletonList"), skeleton.indexOf("const TEXT_X"));
    expect(listBody).toContain("<SheenProvider>");
    expect(listBody).toContain("<SkeletonRowBody");
    expect(listBody).not.toContain("<SkeletonRow ");
  });

  test("IconButton, PressScale, Button, and Glass are memoized and drop redundant context subscriptions", () => {
    const iconBtn = read("src/ui/IconButton.tsx");
    expect(iconBtn).toContain("export const IconButton = memo(");
    expect(iconBtn).toContain("depth={false}");
    const iconBtnBody = iconBtn.slice(
      iconBtn.indexOf("export const IconButton"),
      iconBtn.indexOf("export function usePlateEdge"),
    );
    expect(iconBtnBody).not.toContain("usePlateEdge()");

    const press = read("src/ui/PressScale.tsx");
    expect(press).toContain("export const PressScale = memo(");
    expect(press).toContain("depth?: boolean;");
    expect(press).toContain("return depth ? <PressDepth.Provider value={k}>{body}</PressDepth.Provider> : body;");
    expect(press).toContain("useMemo(() => ({ ...motion.press, reduceMotion: ReduceMotion.Never })");

    const btn = read("src/ui/Button.tsx");
    expect(btn).toContain("export const Button = memo(");
    expect(btn).toContain("depth={false}");

    const glass = read("src/ui/Glass.tsx");
    expect(glass).toContain("export const Glass = memo(");
    expect(glass).toContain("function AndroidBlurGlass(");
    expect(glass).toContain('Platform.OS === "android" ? AndroidGlassEntry : GlassSurface');
  });

  test("PushedHeader isolates web insets, glass/scrollUnder hooks, and actions JSON.stringify", () => {
    const parts = read("src/features/shared/parts.tsx");
    expect(parts).toContain("export const PushedHeader = memo(IS_WEB ? WebPushedHeader : PushedHeaderMode);");
    expect(parts).toContain("function WebPushedHeader(");
    expect(parts).toContain("function PushedHeaderWithActions(");
    expect(parts).toContain("function GlassPushedHeader(");
    expect(parts).not.toContain("useScrollUnderPushedOptions");
  });

  test("closed sheets avoid mounting <Sheet> hooks and closed child trees until opened", () => {
    const picker = read("src/features/shared/PickerSheet.tsx");
    expect(picker).toContain("if (!ask && !open) return null;");

    const firstRun = read("src/features/right-hand/FirstRun.tsx");
    expect(firstRun).toMatch(/\{templates !== null \? \(\s*<TeamTemplatesSheet/);

    const templatePicker = read("src/features/routines/TemplatePicker.tsx");
    expect(templatePicker).toContain("if (!sheetMounted && value === undefined)");
    expect(templatePicker).toContain("{sheetMounted ? (");

    const voiceReview = read("src/features/voice/VoiceReviewSheet.tsx");
    expect(voiceReview).toContain("if (!props.open && !mounted) return null;");
    expect(voiceReview).toContain("onGone={onGone}");

    const designEditor = read("src/features/review/DesignEditor.tsx");
    expect(designEditor).toContain("{layersMounted || showLayers ? (");
    expect(designEditor).toContain("onGone={() => setLayersMounted(false)}");
  });

  test("EventPill and TokenWrap avoid layout-thrash state updates and idle Animated.View wrappers", () => {
    const pill = read("src/ui/EventPill.tsx");
    expect(pill).toContain("export const EventPill = memo(");
    expect(pill).toContain("const measure = list.length > 0 && !wraps;");
    expect(pill).toContain("onLayout={measure ? onRoomLayout : undefined}");
    expect(pill).toContain("setRoom((prev) => (prev === next ? prev : next))");
    expect(pill).toContain("<UnderContext.Provider value={stacked}>\n                {list.map(");

    const token = read("src/ui/Token.tsx");
    expect(token).toContain("export const Token = memo(");
    expect(token).toContain("if (!fresh || reducedMotion) {");
    expect(token).toContain("limit !== null");
  });

  test("WhatsApp polling pauses in background, SwipeToReply splits disabled/idle SVG, and media sources are memoized", () => {
    const waLogic = read("src/features/whatsapp/logic.ts");
    expect(waLogic).toContain("useAppInFront()");
    expect(waLogic).toContain("if (!active)");
    expect(waLogic).toContain("backgrounded.current = true");

    const chatParts = read("src/features/whatsapp/ChatParts.tsx");
    expect(chatParts).toContain("if (!enabled) return <>{children}</>;");
    expect(chatParts).toContain("useMemo<PanGestureConfig>");
    expect(chatParts).toContain("{swiping ? <SwipeReplyArrow");

    const waLook = read("src/features/whatsapp/look.tsx");
    expect(waLook).toContain("export const WaGlyph = memo(");
    expect(waLook).toContain("export const WaTicks = memo(");
    expect(waLook).toContain("const PHOTO_START =");
    expect(waLook).toContain("const PHOTO_END =");

    const waMedia = read("src/features/whatsapp/MediaBubbles.tsx");
    expect(waMedia).toContain("const thumbSource = useMemo(");
    expect(waMedia).toContain("const AlbumTile = memo(");
  });

  test("PhoneCallCard isolates 1 Hz timer into memoized AppState-gated CallStatusLine", () => {
    const card = read("src/features/phone-call/PhoneCallCard.tsx");
    expect(card).toContain("const CallStatusLine = memo(");
    expect(card).toContain("useNow(1_000)");
    expect(card).not.toContain("setInterval");
  });

  test("AndroidGlassTabBar and SwipeBackHost drop useWindowDimensions; ProviderStack drops boxShadow", () => {
    const tabBar = read("src/features/shell/AndroidGlassTabBar.tsx");
    expect(tabBar).not.toContain("useWindowDimensions");
    expect(tabBar).toContain("PixelRatio.getFontScale()");
    expect(tabBar).toContain("const AndroidTabItem = memo(");
    expect(read("src/ui/TabGlyphSvg.tsx")).toContain("export const TabGlyphSvg = memo(");

    const swipeBack = read("src/ui/android/SwipeBackHost.tsx");
    expect(swipeBack).not.toContain("useWindowDimensions");
    expect(swipeBack).toContain("const widthSv = useSharedValue(");
    expect(swipeBack).toContain("onLayout={onHostLayout}");
    expect(swipeBack).toContain('display: "none"');

    const logo = read("src/ui/ProviderLogo.tsx");
    expect(logo).toContain("export const ProviderLogo = memo(");
    expect(logo).toContain("export const ProviderStack = memo(");
    const stackBody = logo.slice(logo.indexOf("export const ProviderStack"));
    expect(stackBody).not.toContain("boxShadow");
    expect(stackBody).toContain("borderWidth: STACK_RING");
  });

  test("DesignPostCard windows slide images, ReviewCards memoizes Poster source, and polling hooks gate on focus/unmount", () => {
    const post = read("src/features/review/DesignPostCard.tsx");
    expect(post).toContain("export const DesignPostCard = memo(");
    expect(post).toContain("const Glyph = memo(");
    expect(post).toContain("Math.abs(i - (page - 1)) <= 1");
    expect(post).toContain("setWidth((prev) => (prev === w ? prev : w))");

    const reviewCards = read("src/features/review/ReviewCards.tsx");
    expect(reviewCards).toContain("const Poster = memo(");
    expect(reviewCards).toContain("const source = useMemo(() => (uri ? ownSource(uri, uri) : null), [uri]);");

    expect(read("src/features/media-gen/hooks.ts")).toContain("useIsFocused()");
    const outages = read("src/features/outages/queries.ts");
    expect(outages).toContain("useSettledFocus()");
    expect(outages).toContain("cachedRequester");

    const taskHooks = read("src/features/task-manager/hooks.ts");
    expect(taskHooks).toContain("clearTimeout(timer)");
    expect(taskHooks).toContain("timers.current");

    const appConnect = read("src/features/settings/AppConnectScreen.tsx");
    expect(appConnect).toContain("useIsFocused()");
    expect(appConnect).toContain("watching && focused ? POLL_MS : false");
    expect(appConnect).toContain("}, [app, data]);");
  });

  test("watchOS SwiftUI views use static gradients, Equatable value views, LazyVStack, and throttled scrollTo", () => {
    const theme = read("targets/watch/Design/WatchTheme.swift");
    expect(theme).toContain("static let bevel = LinearGradient(");
    expect(theme).toContain("static let limeButton = LinearGradient(");
    expect(theme).not.toContain("static var bevel:");
    expect(theme).not.toContain("static var limeButton:");
    expect(theme).toContain("struct WatchStageCanvas: View, Equatable");

    const home = read("targets/watch/Views/VoiceHomeView.swift");
    expect(home).not.toContain("store.agents.map(\\.id)");
    expect(home).toContain("struct AgentStagePage: View, Equatable");
    const pageBody = home.slice(home.indexOf("struct AgentStagePage"), home.indexOf("struct AgentActionsSheet"));
    expect(pageBody).not.toContain("@EnvironmentObject");

    const detail = read("targets/watch/Views/AgentDetailView.swift");
    expect(detail).toContain("LazyVStack(alignment: .leading, spacing: 10)");
    expect(detail).toContain("ArraySlice<WatchMessage>");
    expect(detail).toContain("struct MessageRowView: View, Equatable");
    expect(detail).toContain("struct StreamingDraftBubbleView: View, Equatable");
    expect(detail).toContain("draftScrollTask?.cancel()");

    const list = read("targets/watch/Views/AgentListView.swift");
    expect(list).toContain("struct AgentListRow: View, Equatable");
    expect(list).toContain(".equatable()");

    // Verify balanced delimiters across all four edited Swift files.
    for (const file of [
      "targets/watch/Design/WatchTheme.swift",
      "targets/watch/Views/VoiceHomeView.swift",
      "targets/watch/Views/AgentDetailView.swift",
      "targets/watch/Views/AgentListView.swift",
    ]) {
      const text = read(file)
        .replace(/\/\/[^\n]*/g, "")
        .replace(/"(?:\\.|[^"\\])*"/g, '""');
      let braces = 0;
      let parens = 0;
      for (const ch of text) {
        if (ch === "{") braces++;
        else if (ch === "}") braces--;
        else if (ch === "(") parens++;
        else if (ch === ")") parens--;
        expect(braces).toBeGreaterThanOrEqual(0);
        expect(parens).toBeGreaterThanOrEqual(0);
      }
      expect({ file, braces, parens }).toEqual({ file, braces: 0, parens: 0 });
    }
  });
});
