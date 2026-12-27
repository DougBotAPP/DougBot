import { describe, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DOUG_COLORS } from "@dougbot/ui/brand/doug-colors";
import { artFrame, artTransform, DOUG_FACES, eyePathD, eyeShape, eyeStroke } from "@dougbot/ui/motion/doug-face";
import { Resvg } from "@resvg/resvg-js";
import { decodePng, encodePng, opaquePng, png, reencodePng } from "../scripts/icon-png.mjs";
import { iconSvg, SHIPPED_ICON } from "../src/brand/doug-icons.js";
import { dougColorOf, dougLogoXml } from "../src/features/doug-central/logic";
import { agentLook, displayCase } from "../src/features/shared/logic";
import type { NavState } from "../src/features/wide/where";
import { FOCUS_RIM, focusRim, GLASS_INK, glassInk, STAGE_LOOK, stageLook } from "../src/ui/glass-look";
import { headArt, logoFigure, logoGround } from "../src/ui/motion/doug-art";

const keptStore = new Map<string, string>();
mock.module("expo-secure-store", () => ({
  getItem: (key: string) => keptStore.get(key) ?? null,
  setItem: (key: string, value: string) => void keptStore.set(key, value),
  getItemAsync: async (key: string) => keptStore.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void keptStore.set(key, value),
  deleteItemAsync: async (key: string) => void keptStore.delete(key),
}));
mock.module("expo-constants", () => ({ default: {} }));
mock.module("react-native", () => ({
  Platform: { OS: "android", select: <T>(obj: Record<string, T>) => obj.android ?? obj.default },
  Dimensions: {
    get: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    addEventListener: () => ({ remove: () => undefined }),
  },
  StyleSheet: { create: <T>(s: T) => s, absoluteFill: {} },
  View: () => null,
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
}));
mock.module("react-native-svg", () => ({ SvgXml: () => null }));
mock.module("react-native-safe-area-context", () => ({
  SafeAreaInsetsContext: { Provider: () => null },
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module("expo-router", () => ({ useNavigationContainerRef: () => ({ addListener: () => () => {} }) }));
mock.module("expo-router/react-navigation", () => ({ CommonActions: {}, StackActions: {}, TabActions: {} }));
mock.module("@/ui/navigation", () => ({ router: {} }));
mock.module("@/providers/org", () => ({ useOrg: () => ({ orgId: "o1" }) }));
mock.module("@/providers/realtime", () => ({ useRealtime: () => ({ connection: null }) }));
mock.module("@/ui", () => ({
  haptics: { light: () => undefined },
  rememberAgentLooks: () => undefined,
  useTheme: () => ({ colors: {} }),
  useToast: () => () => undefined,
}));

const { presenceOf } = await import("../src/features/status/hooks");
const { whereStoreFor } = await import("../src/features/wide/useWhere");
const { DOUG_LOGO_XML, scopeSvgIds } = await import("../src/ui/DougLogo");

const MOBILE = join(import.meta.dir, "..");
const readSrc = (rel: string) => readFileSync(join(MOBILE, rel), "utf8");

function walkPngs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkPngs(full, out);
    else if (entry.name.endsWith(".png")) out.push(full);
  }
  return out;
}

/** Reference multi-pass implementation of `scopeSvgIds` for exact character-level parity checks. */
function referenceScopeSvgIds(xml: string, scope: string): string {
  const ids = [...xml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1] ?? "");
  let out = xml;
  for (const id of ids) {
    const own = `${id}-${scope}`;
    out = out
      .split(`id="${id}"`)
      .join(`id="${own}"`)
      .split(`url(#${id})`)
      .join(`url(#${own})`)
      .split(`href="#${id}"`)
      .join(`href="#${own}"`);
  }
  return out;
}

describe("frozen glass-look and Stage singletons", () => {
  test("stageLook, glassInk, and focusRim return frozen singleton references", () => {
    for (const scheme of ["dark", "light"] as const) {
      expect(stageLook(scheme)).toBe(STAGE_LOOK[scheme]);
      expect(Object.isFrozen(stageLook(scheme))).toBe(true);
      expect(Object.isFrozen(stageLook(scheme).topLeftGreen)).toBe(true);
      expect(Object.isFrozen(stageLook(scheme).bottomRightSilver)).toBe(true);

      expect(glassInk(scheme)).toBe(GLASS_INK[scheme]);
      expect(Object.isFrozen(glassInk(scheme))).toBe(true);

      expect(focusRim(scheme)).toBe(FOCUS_RIM.glass[scheme]);
      expect(focusRim(scheme, true)).toBe(FOCUS_RIM.simple[scheme]);
      expect(Object.isFrozen(focusRim(scheme))).toBe(true);
      expect(Object.isFrozen(focusRim(scheme, true))).toBe(true);
    }
    const accentA = focusRim("dark", false, "#9CFA05");
    const accentB = focusRim("dark", false, "#9CFA05");
    expect(accentA).toBe(accentB);
    expect(Object.isFrozen(accentA)).toBe(true);
  });

  test("Stage precomputes STAGE_STOPS and exits on Android NativeStageView before usePane or useId", () => {
    const stage = readSrc("src/ui/Stage.tsx");
    expect(stage).toContain("export const STAGE_STOPS");
    expect(stage).toContain("export function stageWebBackground");
    const stageFn = stage.slice(stage.indexOf("export const Stage = memo("));
    expect(stageFn).not.toContain("usePane(");
    expect(stageFn).not.toContain("useId(");
  });
});

describe("adaptive lossless PNG encoding and pixel-exact committed assets", () => {
  test("encodePng / decodePng round-trips bit-exact across synthetic RGB and RGBA patterns", () => {
    const patterns: {
      name: string;
      w: number;
      h: number;
      ct: 2 | 6;
      fill: (x: number, y: number, c: number) => number;
    }[] = [
      { name: "solid-rgb", w: 32, h: 32, ct: 2, fill: (_x, _y, c) => (c === 1 ? 250 : 12) },
      { name: "h-grad-rgb", w: 64, h: 32, ct: 2, fill: (x, _y, c) => (x * 4 + c * 31) & 0xff },
      {
        name: "v-grad-rgba",
        w: 32,
        h: 64,
        ct: 6,
        fill: (_x, y, c) => (c === 3 ? (y * 4) & 0xff : (y * 3 + c * 40) & 0xff),
      },
      { name: "diag-rgba", w: 48, h: 48, ct: 6, fill: (x, y, c) => (x * 5 + y * 7 + c * 19) & 0xff },
      { name: "checker-rgba", w: 40, h: 40, ct: 6, fill: (x, y, c) => ((x + y) % 2 === 0 ? 255 : c === 3 ? 128 : 0) },
    ];

    for (const p of patterns) {
      const bpp = p.ct === 6 ? 4 : 3;
      const pixels = Buffer.alloc(p.w * p.h * bpp);
      for (let y = 0; y < p.h; y++) {
        for (let x = 0; x < p.w; x++) {
          for (let c = 0; c < bpp; c++) {
            pixels[(y * p.w + x) * bpp + c] = p.fill(x, y, c);
          }
        }
      }
      const encoded = encodePng(p.w, p.h, pixels, p.ct);
      const decoded = decodePng(encoded);
      expect(decoded).not.toBeNull();
      expect(decoded?.width).toBe(p.w);
      expect(decoded?.height).toBe(p.h);
      expect(decoded?.colorType).toBe(p.ct);
      expect(decoded?.pixels.equals(pixels)).toBe(true);
    }
  });

  test("png() matches Resvg.asPng() pixel-for-pixel (including semi-transparent edges) and shrinks size", () => {
    const svg = iconSvg(SHIPPED_ICON, "front");
    const rawResvg = Buffer.from(
      new Resvg(svg, { fitTo: { mode: "width", value: 256 }, font: { loadSystemFonts: false } }).render().asPng(),
    );
    const optimized = png(svg, 256);
    const decRaw = decodePng(rawResvg);
    const decOpt = decodePng(optimized);
    expect(decRaw).not.toBeNull();
    expect(decOpt).not.toBeNull();
    expect(decOpt?.colorType).toBe(6);
    expect(decRaw && decOpt ? decOpt.pixels.equals(decRaw.pixels) : false).toBe(true);
    expect(optimized.length).toBeLessThan(rawResvg.length);

    // Opaque RGB icon has colorType 2 (no alpha channel) and never grows under reencodePng.
    const opaque = opaquePng(iconSvg(SHIPPED_ICON), 256);
    const decOpaque = decodePng(opaque);
    expect(decOpaque?.colorType).toBe(2);
    expect(reencodePng(opaque).length).toBeLessThanOrEqual(opaque.length);
  });

  test("all 91 committed mobile PNGs decode cleanly and round-trip pixel-identically", () => {
    const files = [
      ...walkPngs(join(MOBILE, "assets/app-icons")),
      ...walkPngs(join(MOBILE, "assets/images")),
      ...walkPngs(join(MOBILE, "plugins/carplay/doug")),
      join(MOBILE, "targets/watch/watch-icon.png"),
    ];
    expect(files.length).toBe(91);
    for (const file of files) {
      const bytes = readFileSync(file);
      const dec = decodePng(bytes);
      expect(dec).not.toBeNull();
      const reencoded = reencodePng(bytes);
      const decAfter = decodePng(reencoded);
      expect(decAfter).not.toBeNull();
      expect(dec && decAfter ? decAfter.pixels.equals(dec.pixels) : false).toBe(true);
      expect(reencoded.length).toBeLessThanOrEqual(bytes.length);
    }
  }, 30_000);
});

describe("SVG id scoping and Doug logo caching", () => {
  test("single-pass scopeSvgIds matches reference multi-pass output across all Doug SVG assets", () => {
    const samples = [
      DOUG_LOGO_XML,
      logoFigure(),
      logoGround(),
      headArt(true),
      headArt(false),
      ...DOUG_COLORS.map((c) => dougLogoXml(c)),
    ];
    for (const [i, xml] of samples.entries()) {
      const scope = `s${i}abc`;
      expect(scopeSvgIds(xml, scope)).toBe(referenceScopeSvgIds(xml, scope));
    }
  });

  test("dougLogoXml caches per valid Doug color and DougLogo/DougMark skip scopeSvgIds on native", () => {
    for (const color of DOUG_COLORS) {
      expect(dougColorOf(color)).toBe(color);
      expect(dougLogoXml(color)).toBe(dougLogoXml(color));
    }
    expect(dougColorOf("unknown")).toBe("green");
    expect(dougLogoXml("unknown")).toBe(dougLogoXml("green"));
    expect(readSrc("src/ui/DougLogo.tsx")).toContain('Platform.OS === "web"');
    expect(readSrc("src/features/doug-central/DougMark.tsx")).toContain('Platform.OS === "web"');
  });
});

describe("shared/logic caching, AgentAvatar photo fast-path, and Dither pruning", () => {
  test("agentLook caches per object identity via WeakMap and displayCase caches with bounded eviction", () => {
    const agent = {
      id: "ag_1",
      name: "ROSA (SEO)",
      appearance: {
        color: "#A1B2C3",
        eyes: "wide",
        accessory: "crown",
        shape: "squircle",
        figure: "flor",
        material: "vidro",
      },
    };
    const first = agentLook(agent);
    const second = agentLook(agent);
    expect(first).toBe(second);
    expect(first.color).toBe("#a1b2c3");
    expect(first.eyes).toBe("wide");
    expect(first.accessory).toBe("crown");
    expect(agentLook(null)).toBe(agentLook(undefined));
    expect(Object.isFrozen(agentLook(undefined))).toBe(true);

    expect(displayCase("ROSA (SEO)")).toBe("Rosa (SEO)");
    expect(displayCase("junin")).toBe("Junin");
    expect(displayCase("QA")).toBe("QA");
    // Exercise bounded 256-entry cache eviction without stale or wrong output.
    for (let i = 0; i < 300; i++) {
      expect(displayCase(`AGENT_${i}`)).toBe(`Agent_${i}`);
    }
    expect(displayCase("ROSA (SEO)")).toBe("Rosa (SEO)");
  });

  test("dead runtime imports and helpers are removed from shared/logic, AgentAvatar, and Dither", () => {
    const logic = readSrc("src/features/shared/logic.ts");
    expect(logic).toContain('import type { AgentColorName } from "@dougbot/ui/agent/engine";');
    expect(logic).not.toMatch(/import\s*\{[^}]*isHexColor[^}]*\}\s*from/);

    const avatar = readSrc("src/agent/AgentAvatar.tsx");
    expect(avatar).not.toContain("export function agentFrame");
    expect(avatar).not.toContain("@dougbot/ui/sky/avatar");
    expect(avatar).not.toContain("./recorder");
    expect(avatar).toContain("const needsBot = !photo || failed;");

    const dither = readSrc("src/sky/Dither.tsx");
    expect(dither).not.toContain("export function effectOf");
    expect(dither).not.toContain("@shopify/react-native-skia");
    expect(dither).toContain('import type { DitherKind } from "./shaders";');
  });
});

describe("status/hooks presenceOf caching and O(1) AI status index", () => {
  test("presenceOf pre-indexes AI state and caches per-agent and per-person results", () => {
    const fakeT = ((k: string) => k) as Parameters<typeof presenceOf>[4];
    const people = [
      { userId: "u1", name: "Ada", presence: "online" as const, status: null },
      { userId: "u2", name: "Bob", presence: "away" as const, status: { text: "Lunch", emoji: "🍱", until: null } },
    ] as unknown as Parameters<typeof presenceOf>[1];
    const agents = [
      {
        agentId: "a1",
        presence: "busy" as const,
        working: true,
        work: null,
        status: { by: "self" as const, kind: "task" as const, text: "Deploying", emoji: "🚀" },
      },
      {
        agentId: "a2",
        presence: "online" as const,
        working: false,
        work: null,
        status: { by: "self" as const, kind: "task" as const, text: "Idle", emoji: null },
      },
    ] as unknown as Parameters<typeof presenceOf>[2];
    const ai = {
      agents: [
        { agentId: "a1", state: "ready" as const },
        { agentId: "a2", state: "no_ai" as const },
      ],
    } as unknown as Parameters<typeof presenceOf>[3];

    const p = presenceOf("org_test_perf", people, agents, ai, fakeT, "pt-BR");
    const a1First = p.agent("a1");
    const a1Second = p.agent("a1");
    expect(a1First).toBe(a1Second);
    expect(a1First?.noAi).toBe(false);
    expect(a1First?.line?.text).toContain("Deploying");

    const a2 = p.agent("a2");
    expect(a2?.noAi).toBe(true);
    expect(a2?.line).toBeNull();

    const u1First = p.person("u1");
    const u1Second = p.person("u1");
    expect(u1First).toBe(u1Second);
    expect(u1First?.presence).toBe("online");
    expect(p.person("missing")).toBeNull();
  });
});

describe("whereStoreFor single navigation listener fan-in", () => {
  test("shares one state listener across many subscribers and deduplicates identical Where snapshots", () => {
    let navState: NavState = {
      index: 0,
      routes: [
        {
          name: "(app)",
          state: {
            index: 1,
            routes: [
              { name: "(tabs)", state: { index: 0, routes: [{ name: "(chats)" }] } },
              { name: "chat/[channelId]", params: { channelId: "ch_1", thread: "th_1" } },
            ],
          },
        },
      ],
    };
    const navListeners = new Set<() => void>();
    let addCalls = 0;
    let removeCalls = 0;
    const container = {
      addListener: (_event: "state", fn: () => void) => {
        addCalls++;
        navListeners.add(fn);
        return () => {
          removeCalls++;
          navListeners.delete(fn);
        };
      },
    };
    let rootReads = 0;
    const readRoot = () => {
      rootReads++;
      return navState;
    };

    const store = whereStoreFor(container, readRoot);
    expect(whereStoreFor(container, readRoot)).toBe(store);

    const notified = new Array<number>(50).fill(0);
    const unsubs = notified.map((_, i) => store.subscribe(() => notified[i]++));
    expect(addCalls).toBe(1);
    expect(navListeners.size).toBe(1);

    // Emit state event where Where is unchanged: readRoot runs once, zero subscribers notified.
    const readsBeforeNoop = rootReads;
    for (const fn of navListeners) fn();
    expect(rootReads - readsBeforeNoop).toBe(1);
    expect(notified.every((n) => n === 0)).toBe(true);

    // Navigate to another channel: readRoot runs once, all 50 subscribers notified once.
    navState = {
      index: 0,
      routes: [
        {
          name: "(app)",
          state: {
            index: 1,
            routes: [
              { name: "(tabs)", state: { index: 0, routes: [{ name: "(chats)" }] } },
              { name: "chat/[channelId]", params: { channelId: "ch_2" } },
            ],
          },
        },
      ],
    };
    const readsBeforeChange = rootReads;
    for (const fn of navListeners) fn();
    expect(rootReads - readsBeforeChange).toBe(1);
    expect(store.get().channelId).toBe("ch_2");
    expect(store.get().threadId).toBeNull();
    expect(notified.every((n) => n === 1)).toBe(true);

    // Unsubscribing all 50 tears down the single underlying navigation listener.
    for (const u of unsubs) u();
    expect(removeCalls).toBe(1);
    expect(navListeners.size).toBe(0);
  });
});

describe("shared UI, list virtualization, worklet isolation, and native module contracts", () => {
  test("ChatsRowEnvHost is reused by ConversationListScreen, FoldPanels, and MissionsScreen with LegendList", () => {
    const host = readSrc("src/features/chats/row-env-host.tsx");
    expect(host).toContain("export const ChatsRowEnvHost");
    expect(host).toContain("<ChatsRowEnvContext.Provider");

    for (const file of [
      "src/features/chats/ConversationListScreen.tsx",
      "src/features/chat/FoldPanels.tsx",
      "src/features/issues/MissionsScreen.tsx",
    ]) {
      const code = readSrc(file);
      expect(code).toContain("<ChatsRowEnvHost");
      expect(code).toContain("<LegendList");
    }
    expect(readSrc("src/features/chat/FoldPanels.tsx")).not.toContain("ScrollView");
  });

  test("pane.tsx uses a single shared Dimensions external store and memoizes Pane", () => {
    const pane = readSrc("src/ui/pane.tsx");
    expect(pane).toContain("useSyncExternalStore");
    expect(pane).toMatch(/Dimensions\.addEventListener\(\s*"change"/);
    expect(pane).toContain("useMemo<Pane>");
    expect(pane).not.toContain("useWindowDimensions");
  });

  test("DougFace static SVG eyes match doug-face geometry and LaunchSplash / WorkspaceSwitch isolate worklets", () => {
    for (const art of ["logo", "head"] as const) {
      const frame = artFrame(art);
      const transform = artTransform(art);
      for (const face of DOUG_FACES) {
        const motion = { lookX: 0, lookY: face === "thinking" ? -0.5 : 0, open: 1, blink: 0 };
        const left = eyeStroke(eyeShape(face, 0), motion);
        const right = eyeStroke(eyeShape(face, 1), motion);
        expect(frame.box).toBeGreaterThan(0);
        expect(transform).toContain("translate(");
        expect(eyePathD(left)).toMatch(/^M[\d.-]+ [\d.-]+Q[\d.-]+ [\d.-]+ [\d.-]+ [\d.-]+$/);
        expect(eyePathD(right)).toMatch(/^M[\d.-]+ [\d.-]+Q[\d.-]+ [\d.-]+ [\d.-]+ [\d.-]+$/);
      }
    }

    const faceSrc = readSrc("src/ui/motion/DougFace.tsx");
    expect(faceSrc).toContain("export function staticEyePaths(");
    expect(faceSrc).toContain("<DougFaceStatic");
    expect(faceSrc).toContain("const isStatic = !drive && (!alive || (!light && reduced));");

    const splash = readSrc("src/features/launch/LaunchSplash.tsx");
    expect(splash).toContain("function LaunchOrbCurtain(");
    expect(splash).toContain("function LaunchFlatCurtain(");
    const flatBody = splash.slice(
      splash.indexOf("function LaunchFlatCurtain("),
      splash.indexOf("export function LaunchSplash("),
    );
    expect(flatBody).not.toContain("launchOrbFrame");
    expect(flatBody).not.toContain("orbUniforms");

    const sw = readSrc("src/features/launch/WorkspaceSwitch.tsx");
    expect(sw).not.toContain("@shopify/react-native-skia");
    expect(sw).not.toContain("<DougWalkStage");
    expect(sw).not.toContain('from "@/ui/motion/DougWalkStage"');
    expect(sw).toContain('require("./WorkspaceSwitchCurtain")');
  });

  test("ClientScreen, CategoryScreens, and Command eliminate nested O(N*M) scans", () => {
    const client = readSrc("src/features/portal/ClientScreen.tsx");
    expect(client).toContain("cardByItemId");
    expect(client).toContain("<LegendList");
    expect(client).not.toContain("portalClientLogos(");
    expect(client).not.toContain("portalClientColors(");

    const categories = readSrc("src/features/categories/CategoryScreens.tsx");
    expect(categories).toContain("channelLinesByCategory");
    expect(categories).toContain("channelCountsByCategory");
    expect(categories).not.toContain("(channels.data ?? []).filter((c) => c.categoryId === x.id).length");

    const cmd = readSrc("src/features/doug-central/Command.tsx");
    expect(cmd).toContain("workspaceById");
    expect(cmd).not.toContain("workspaces.find((x) => x.orgId === r.orgId)");
  });

  test("Android AppIconModule, ApkUpdaterModule, app-icon.ts, and Swift targets apply IPC and caching wins", () => {
    const appIconKt = readSrc("modules/app-icon/android/src/main/java/app/dougbot/appicon/AppIconModule.kt");
    expect(appIconKt).toContain("PackageManager.GET_ACTIVITIES or PackageManager.MATCH_DISABLED_COMPONENTS");
    expect(appIconKt).toContain("getSharedPreferences(");
    expect(appIconKt).toContain("manifestEnabledMap(");

    const appIconTs = readSrc("src/features/me/app-icon.ts");
    expect(appIconTs).toContain("export function nativeIconNames()");
    expect(appIconTs).not.toContain("const NAMES = Platform.OS");

    const apkKt = readSrc("modules/apk-updater/android/src/main/java/app/dougbot/apkupdater/ApkUpdaterModule.kt");
    expect(apkKt).toContain("fun readStringAt(index: Int)");
    expect(apkKt).not.toContain("fun readStringPool(");
    expect(apkKt).toContain("headConn.url?.toString()");
    expect(apkKt).toContain('AsyncFunction("clearDownloaded")');
    expect(apkKt).not.toMatch(/\bFunction\("clearDownloaded"\)/);

    const intentsSwift = readSrc("targets/live-activity/DougTalkIntents.swift");
    expect(intentsSwift).toContain("static let defaults: UserDefaults");
    expect(intentsSwift).toContain("static let decoder = JSONDecoder()");
    expect(intentsSwift).toContain("let wanted = Set(identifiers)");

    const watchModels = readSrc("targets/watch/Models/WatchModels.swift");
    expect(watchModels).toContain("static let defaults: UserDefaults");
    expect(watchModels).toContain("static let decoder = JSONDecoder()");
    expect(watchModels).toContain("static let encoder = JSONEncoder()");

    const watchBridge = readSrc("targets/watch/Services/WatchSessionBridge.swift");
    expect(watchBridge).toContain("WatchAppGroup.decoder");
    expect(watchBridge).not.toContain("let decoder = JSONDecoder()");
  });
});
