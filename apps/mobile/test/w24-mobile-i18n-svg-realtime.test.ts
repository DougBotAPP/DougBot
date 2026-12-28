import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ConnectionStatus, RealtimeConnection } from "@dougbot/client";
import { type AppLocale, DEFAULT_LOCALE, LOCALE_CODES } from "@dougbot/i18n/locale";
import { mergeLocaleTrees } from "@dougbot/i18n/tree";
import i18n from "i18next";
import type { AppStateStatus } from "react-native";
import { featureKeysEn, featureKeysEnBoot } from "../src/features/i18n/keys.en";
import { featureKeysEnRest } from "../src/features/i18n/keys.en.rest";
import { featureKeysPtBR, featureKeysPtBRBoot } from "../src/features/i18n/keys.pt-BR";
import { featureKeysPtBRRest } from "../src/features/i18n/keys.pt-BR.rest";
import {
  createFeatureMissingKeyHandler,
  hasDeferredFeatureLocale,
  isFeatureRestHydrated,
  loadFeatureBootLocale,
  loadFeatureRestLocale,
} from "../src/features/i18n/locales";
import { portalWords } from "../src/features/portal/words";
import { whatsappWords } from "../src/features/whatsapp/words";
import { withMobileKeys } from "../src/i18n/merge";
import type { RealtimeState } from "../src/providers/realtime";
import { ICON_NAMES, ICONS, type IconShape } from "../src/ui/icons.data";

const MOBILE_SRC = join(import.meta.dir, "../src");
const readSrc = (rel: string) => readFileSync(join(MOBILE_SRC, rel), "utf8");
const sizeSrc = (rel: string) => statSync(join(MOBILE_SRC, rel)).size;

function leafEntries(tree: object, prefix = ""): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") out.push([path, v]);
    else if (v && typeof v === "object") out.push(...leafEntries(v, path));
  }
  return out;
}

/** Creates an isolated boot-only i18next instance matching `providers/i18n.ts` without global RN mocks. */
function createBootOnlyI18n(lng: AppLocale) {
  const instance = i18n.createInstance();
  const startupCodes = [...new Set<AppLocale>([lng, DEFAULT_LOCALE])];
  const resources = Object.fromEntries(
    startupCodes.map((code) => [
      code,
      withMobileKeys({ [code]: { translation: {} } }, { [code]: loadFeatureBootLocale(code) })[code] ?? {},
    ]),
  );
  void instance.init({
    resources,
    lng,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: LOCALE_CODES,
    load: "currentOnly",
    interpolation: { escapeValue: false },
    initAsync: false,
    parseMissingKeyHandler: createFeatureMissingKeyHandler(instance),
  });
  return instance;
}

/**
 * Loads the pure `nextRealtimeForeground` and `nextRealtimeState` functions straight from `providers/realtime.tsx`
 * without importing React Native or colliding with other test files' `mock.module("@/providers/realtime")`.
 */
function loadRealtimeHelpers(): {
  nextRealtimeForeground: (prev: boolean, next: AppStateStatus) => boolean;
  nextRealtimeState: (
    prev: RealtimeState,
    connection: RealtimeConnection | null,
    status: ConnectionStatus,
  ) => RealtimeState;
} {
  const source = readSrc("providers/realtime.tsx");
  const fgMatch = source.match(/export function nextRealtimeForeground[\s\S]*?\n\}/);
  const stMatch = source.match(/export function nextRealtimeState[\s\S]*?\n\}/);
  if (!fgMatch || !stMatch) throw new Error("Missing exported realtime helpers in providers/realtime.tsx");
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const js = transpiler.transformSync(`${fgMatch[0]}\n${stMatch[0]}`).replaceAll("export function ", "function ");
  return new Function(`${js}\nreturn { nextRealtimeForeground, nextRealtimeState };`)() as ReturnType<
    typeof loadRealtimeHelpers
  >;
}

describe("cold-start mobile feature i18n split + zero-flash parseMissingKeyHandler", () => {
  test("boot subsets cut pre-Frame-0 feature i18n payload by >80% while preserving 100% key parity", () => {
    const enBootBytes = JSON.stringify(featureKeysEnBoot).length;
    const enFullBytes = JSON.stringify(featureKeysEn).length;
    const ptBootBytes = JSON.stringify(featureKeysPtBRBoot).length;
    const ptFullBytes = JSON.stringify(featureKeysPtBR).length;

    expect(enBootBytes / enFullBytes).toBeLessThan(0.2);
    expect(ptBootBytes / ptFullBytes).toBeLessThan(0.2);

    // Merged lazy trees match explicit boot + rest deep merge identically.
    expect(leafEntries(featureKeysEn).sort()).toEqual(
      leafEntries(mergeLocaleTrees(featureKeysEnBoot, featureKeysEnRest)).sort(),
    );
    expect(leafEntries(featureKeysPtBR).sort()).toEqual(
      leafEntries(mergeLocaleTrees(featureKeysPtBRBoot, featureKeysPtBRRest)).sort(),
    );

    // Boot modules never statically import rest modules at runtime (type-only import + lazy require).
    for (const file of ["features/i18n/keys.en.ts", "features/i18n/keys.pt-BR.ts"]) {
      const code = readSrc(file);
      expect(code).not.toMatch(/^import\s+(?!type\b)[^;]+from\s+["']\.\/keys\.(en|pt-BR)\.rest["']/m);
    }

    // providers/i18n.ts boots with loadFeatureBootLocale and wires createFeatureMissingKeyHandler.
    const provider = readSrc("providers/i18n.ts");
    expect(provider).toContain("loadFeatureBootLocale(code)");
    expect(provider).toContain("parseMissingKeyHandler: createFeatureMissingKeyHandler(i18n)");
    expect(provider).toContain("scheduleFeatureRestHydration(");

    expect(hasDeferredFeatureLocale("en")).toBe(true);
    expect(hasDeferredFeatureLocale("pt-BR")).toBe(true);
    expect(hasDeferredFeatureLocale("es")).toBe(false);
    expect(loadFeatureBootLocale("en")).toBe(featureKeysEnBoot);
    expect(loadFeatureRestLocale("en")).toBe(featureKeysEnRest);
    expect(loadFeatureBootLocale("pt-BR")).toBe(featureKeysPtBRBoot);
    expect(loadFeatureRestLocale("pt-BR")).toBe(featureKeysPtBRRest);
    expect(loadFeatureRestLocale("es")).toBeNull();
  });

  test("parseMissingKeyHandler hydrates deferred keys synchronously on first miss with zero raw-key flashes", () => {
    const inst = createBootOnlyI18n("pt-BR");

    // Before any deferred lookup, rest bundles stay unhydrated.
    expect(isFeatureRestHydrated(inst, "pt-BR")).toBe(false);
    expect(isFeatureRestHydrated(inst, "en")).toBe(false);

    // Boot keys resolve directly without triggering rest hydration.
    expect(inst.t("mobile.app.send")).toBe("Enviar");
    expect(inst.t("mobile.vidro.settings")).toBe(featureKeysPtBRBoot.vidro.settings);
    expect(inst.t("mobile.empty.chats.title")).toBe(featureKeysPtBRBoot.empty.chats.title);
    expect(isFeatureRestHydrated(inst, "pt-BR")).toBe(false);
    expect(isFeatureRestHydrated(inst, "en")).toBe(false);

    // First deferred lookup synchronously loads rest via parseMissingKeyHandler and returns translated text immediately.
    const deferredTitle = inst.t("mobile.vault.search");
    expect(deferredTitle).toBe(featureKeysPtBRRest.vault.search);
    expect(deferredTitle).not.toContain("mobile.vault");
    expect(isFeatureRestHydrated(inst, "pt-BR")).toBe(true);
    expect(isFeatureRestHydrated(inst, "en")).toBe(true);

    // Deferred vidro sub-namespaces merge cleanly alongside boot vidro keys.
    expect(inst.t("mobile.vidro.chat.earlierSessions")).toBe(featureKeysPtBRRest.vidro.chat.earlierSessions);
    expect(inst.t("mobile.vidro.settings")).toBe(featureKeysPtBRBoot.vidro.settings);

    // Explicit English language override works synchronously too.
    expect(inst.t("mobile.devices.title", { lng: "en" })).toBe(featureKeysEnRest.devices.title);

    // Nonexistent keys never recurse infinitely and fall back cleanly.
    expect(inst.t("mobile.definitely.missingKey")).toBe("mobile.definitely.missingKey");
    expect(inst.t("mobile.definitely.missingKey", { defaultValue: "Custom fallback" })).toBe("Custom fallback");
  });

  test("deferred plural and interpolated keys resolve accurately on the very first miss", () => {
    const inst = createBootOnlyI18n("en");
    expect(isFeatureRestHydrated(inst, "en")).toBe(false);

    // First miss is a deferred pluralized + interpolated key.
    const one = inst.t("mobile.table.rows", { count: 1 });
    expect(one).toBe("1 row");
    expect(isFeatureRestHydrated(inst, "en")).toBe(true);

    const many = inst.t("mobile.table.rows", { count: 3 });
    expect(many).toBe("3 rows");
    expect(inst.t("mobile.activity.kind.approval", { count: 1, names: "Doug" })).toBe("Doug asks for approval");
    expect(inst.t("mobile.activity.kind.approval", { count: 2, names: "Doug" })).toBe("Doug ask for approval");
  });
});

describe("lazy bilingual portal/words.ts and whatsapp/words.ts", () => {
  test("entry files stay tiny with zero static runtime locale imports and cache active language cleanly", () => {
    const portalEntry = readSrc("features/portal/words.ts");
    const waEntry = readSrc("features/whatsapp/words.ts");

    expect(sizeSrc("features/portal/words.ts")).toBeLessThan(2048);
    expect(sizeSrc("features/whatsapp/words.ts")).toBeLessThan(2048);
    expect(portalEntry).not.toMatch(/^import\s+(?!type\b)[^;]+from\s+["']\.\/words\.(en|pt-BR)["']/m);
    expect(waEntry).not.toMatch(/^import\s+(?!type\b)[^;]+from\s+["']\.\/words\.(en|pt-BR)["']/m);

    // Caching and language selection parity.
    expect(portalWords("pt-BR")).toBe(portalWords("pt"));
    expect(portalWords("en")).toBe(portalWords("es"));
    expect(portalWords("pt-BR").title).toBe("Gestão");
    expect(portalWords("en").title).toBe("Management");
    expect(Object.keys(portalWords("pt-BR")).sort()).toEqual(Object.keys(portalWords("en")).sort());

    expect(whatsappWords("pt-BR")).toBe(whatsappWords("pt"));
    expect(whatsappWords("en")).toBe(whatsappWords("fr"));
    expect(whatsappWords("pt-BR").tick.sending).toBe("Enviando");
    expect(whatsappWords("en").tick.sending).toBe("Sending");
    expect(Object.keys(whatsappWords("pt-BR")).sort()).toEqual(Object.keys(whatsappWords("en")).sort());
  });
});

describe("collapsed react-native-svg icon primitives in icons.data.ts", () => {
  const isMergeable = (s: IconShape): boolean => {
    if (s.t === "path") return s.sw === undefined;
    if (s.t === "circle") return !s.fill;
    if (s.t === "rect") return !s.fill && s.opacity === undefined && s.rx > 0;
    return false;
  };

  test("reduces native SVG child views from 269 to <=166 with zero consecutive unmerged default-stroke shapes", () => {
    expect(ICON_NAMES.length).toBeGreaterThanOrEqual(149);
    const totalPrimitives = Object.values(ICONS).reduce((acc, shapes) => acc + shapes.length, 0);
    expect(totalPrimitives).toBeLessThanOrEqual(166);
    expect(totalPrimitives).toBe(163);

    for (const [name, shapes] of Object.entries(ICONS)) {
      expect({ name, count: shapes.length }).not.toEqual({ name, count: 0 });
      for (let i = 1; i < shapes.length; i++) {
        const prev = shapes[i - 1];
        const cur = shapes[i];
        const bothMergeable = Boolean(prev && cur && isMergeable(prev) && isMergeable(cur));
        expect({ name, index: i, bothMergeable }).toEqual({ name, index: i, bothMergeable: false });
      }
    }
  });

  test("preserves distinct fills, stroke widths, opacities, and valid compound SVG path syntax", () => {
    // Distinct attributes stay separated.
    expect(ICONS.more).toHaveLength(3);
    expect(ICONS.wait).toHaveLength(3);
    expect(ICONS.target).toHaveLength(2);
    expect(ICONS.server).toHaveLength(2);
    expect(ICONS.gauge).toHaveLength(2);
    expect(ICONS.list).toHaveLength(2);
    expect(ICONS.smile).toHaveLength(2);
    expect(ICONS.issue).toHaveLength(2);

    const validCommands = /^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\s]+$/;
    for (const [name, shapes] of Object.entries(ICONS)) {
      for (const s of shapes) {
        if (s.t !== "path") continue;
        expect({ name, valid: validCommands.test(s.d) }).toEqual({ name, valid: true });
        // Every Z-followed subpath must start with absolute M (never a relative m that drifts coordinates).
        expect({ name, hasZm: /Zm/.test(s.d) }).toEqual({ name, hasZm: false });
      }
    }
  });
});

describe("iOS transient inactive WebSocket stability & state deduplication", () => {
  const { nextRealtimeForeground, nextRealtimeState } = loadRealtimeHelpers();

  test("keeps WS connected across active <-> inactive transitions with zero teardowns or catchUp storms", () => {
    let fg = true;
    let teardowns = 0;
    let reconnects = 0;

    // 10 transient iOS inactive round-trips (Notification Center, Control Center, Face ID, system prompts).
    for (let i = 0; i < 10; i++) {
      const nextInactive = nextRealtimeForeground(fg, "inactive");
      if (fg && !nextInactive) teardowns++;
      if (!fg && nextInactive) reconnects++;
      fg = nextInactive;

      const nextActive = nextRealtimeForeground(fg, "active");
      if (fg && !nextActive) teardowns++;
      if (!fg && nextActive) reconnects++;
      fg = nextActive;
    }
    expect(teardowns).toBe(0);
    expect(reconnects).toBe(0);
    expect(fg).toBe(true);

    // Genuine background transition tears down once.
    fg = nextRealtimeForeground(fg, "inactive");
    expect(fg).toBe(true);
    fg = nextRealtimeForeground(fg, "background");
    expect(fg).toBe(false);

    // Background wake poke into inactive stays disconnected (no spurious socket in background).
    fg = nextRealtimeForeground(fg, "inactive");
    expect(fg).toBe(false);
    fg = nextRealtimeForeground(fg, "background");
    expect(fg).toBe(false);

    // Returning to active reconnects once.
    fg = nextRealtimeForeground(fg, "inactive");
    expect(fg).toBe(false);
    fg = nextRealtimeForeground(fg, "active");
    expect(fg).toBe(true);
  });

  test("deduplicates RealtimeState object identity when connection and status are unchanged", () => {
    const connA = {} as RealtimeConnection;
    const connB = {} as RealtimeConnection;
    const idle: RealtimeState = { connection: null, status: "idle" };

    expect(nextRealtimeState(idle, null, "idle")).toBe(idle);

    const connecting = nextRealtimeState(idle, connA, "connecting");
    expect(connecting).not.toBe(idle);
    expect(nextRealtimeState(connecting, connA, "connecting")).toBe(connecting);

    const open = nextRealtimeState(connecting, connA, "open");
    expect(open).not.toBe(connecting);
    expect(nextRealtimeState(open, connA, "open")).toBe(open);

    const switched = nextRealtimeState(open, connB, "open");
    expect(switched).not.toBe(open);
  });

  test("realtime.tsx uses background-only disconnect and deduplicated state updates", () => {
    const src = readSrc("providers/realtime.tsx");
    expect(src).toContain('AppState.currentState !== "background"');
    expect(src).toContain("nextRealtimeForeground(prev, s)");
    expect(src).toContain("nextRealtimeState(prev,");
    expect(src).not.toContain('setActive(s === "active")');
  });
});

describe("chat sheets split, useMessageActions memoization, and hot screen stability", () => {
  test("sheets.tsx defers heavy sheet sub-modules and memoizes O(L) message parsers", () => {
    const sheets = readSrc("features/chat/sheets.tsx");

    // Heavy extracted sheet modules exist.
    for (const rel of [
      "features/chat/ChannelOptionsSheet.tsx",
      "features/chat/ThreadOptionsSheet.tsx",
      "features/chat/NewMissionSheet.tsx",
      "features/chat/MissionSummarySheet.tsx",
    ]) {
      expect(existsSync(join(MOBILE_SRC, rel))).toBe(true);
    }

    // No eager static runtime imports of heavy sheet dependencies in sheets.tsx.
    for (const forbidden of [
      "../call/CallButton",
      "../categories/CategoryScreens",
      "../files/DeliveryKit",
      "../shared/QuickTiles",
      "../shared/TextArea",
      "../shared/PromptForm",
      "./PassageSheet",
      "./ReportSheet",
      "../missions/logic",
      "../dashboards/logic",
    ]) {
      expect({ forbidden, eager: sheets.includes(`from "${forbidden}"`) }).toEqual({ forbidden, eager: false });
    }

    // useMessageActions memoizes previewOf, chartBlocksOf, and deliveryOf inside useMemo.
    expect(sheets).toMatch(/const \{ text, charts, delivery \} = useMemo\(/);
    expect(sheets).toContain("chartBlocksOf(m.body)");
    expect(sheets).toContain("deliveryOf(m.body)");
    expect(sheets).toContain("const text = previewOf(listedText(m.body, m.meta));");
  });

  test("LargeTitleScreen and hot screens eliminate native prop churn and memoize derived work", () => {
    const lts = readSrc("ui/LargeTitleScreen.tsx");
    expect(lts).toContain("const contentInset = useMemo(");
    expect(lts).toContain("const contentOffset = useMemo(");
    expect(lts).toContain("const contentContainerStyle = useMemo(");
    expect(lts).toContain("const TITLE_ENTERING = FadeIn.duration(200);");
    expect(lts).toContain("const TITLE_EXITING = FadeOutUp.duration(180);");
    expect(lts).not.toContain("contentOffset: { x: 0, y: -headerHeight }");

    const hero = readSrc("features/chats/UpdateHero.tsx");
    expect(hero).toContain("const UpdateHeroEyes = memo(");
    expect(hero).toContain("parseChangelogSections(model.notes, i18n.language)");
    expect(hero).toMatch(/useMemo\(\s*\(\) => parseChangelogSections/);

    const changeAi = readSrc("features/ai/ChangeAiSheet.tsx");
    expect(changeAi).toContain("const Line = memo(");
    expect(changeAi).toMatch(/useMemo\(\s*\(\) => intentOptions\(/);
    expect(changeAi).toMatch(/useMemo\(\s*\(\) => intentPlaces\(/);
    expect(changeAi).toMatch(/useMemo\(\s*\(\) => intentChoices\(/);
    expect(changeAi).toContain("const candidatePlaces = useMemo(");

    const newWidget = readSrc("features/dashboards/NewWidgetScreen.tsx");
    expect(newWidget).toContain("const BuildClock = memo(");
    expect(newWidget).toContain("const destinations = useMemo(() => destinationsOf(list.data), [list.data]);");
    expect(newWidget).toContain("const widgetProp = useMemo(");
    expect(newWidget).toContain("const scrollContentStyle = useMemo(");
  });
});
