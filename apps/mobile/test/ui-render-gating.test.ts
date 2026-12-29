import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

(globalThis as Record<string, unknown>).__DEV__ = false;
setupDom();

import * as React from "react";
import { act, createContext, createElement, memo, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { APP_TEXT_SCALE } from "../src/ui/type-scale";

const MOBILE = join(import.meta.dir, "..");
const mobileRequire = createRequire(join(MOBILE, "package.json"));
const jsxRuntime = mobileRequire("react/jsx-runtime");
const jsxDevRuntime = mobileRequire("react/jsx-dev-runtime");

// Controlled reactive window dimensions store so we can fire exact width/height resizes vs fontScale changes.
let currentWindow = { width: 390, height: 844, scale: 3, fontScale: 1.25 };
const dimListeners = new Set<() => void>();
let dimHookSubscriptions = 0;
let keyboardDismissCalls = 0;
let backHandlerAdds = 0;
let pixelRatioFontScale = 1.15;

function setWindow(patch: Partial<typeof currentWindow>) {
  currentWindow = { ...currentWindow, ...patch };
  for (const fn of [...dimListeners]) fn();
}

function useMockWindowDimensions() {
  const [, setTick] = useState(0);
  const [registered] = useState(() => {
    dimHookSubscriptions++;
    const listener = () => setTick((t) => t + 1);
    dimListeners.add(listener);
    return listener;
  });
  void registered;
  return currentWindow;
}

// Reanimated & Gesture Handler call counters.
let sharedValueCalls = 0;
let animatedStyleCalls = 0;
let panGestureCalls = 0;
let swipeableRenders = 0;
const sharedValueInits: number[] = [];
const pendingTimingCallbacks: Array<(finished?: boolean) => void> = [];

const MockView = ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
  createElement("div", { "data-mock": "view", ...(rest.testID ? { "data-testid": rest.testID } : {}) }, children);
const MockText = ({ children }: { children?: ReactNode }) => createElement("span", null, children);
const MockPressable = ({
  children,
  onPress,
  accessibilityLabel,
}: {
  children?: ReactNode;
  onPress?: () => void;
  accessibilityLabel?: string;
}) => createElement("button", { type: "button", "aria-label": accessibilityLabel, onClick: onPress }, children);
const MockModal = ({ children, visible }: { children?: ReactNode; visible?: boolean }) =>
  visible === false ? null : createElement("div", { "data-mock": "modal" }, children);

const mockAnimBuilder = () => {
  const chain: Record<string, unknown> = {};
  for (const m of [
    "duration",
    "easing",
    "withInitialValues",
    "reduceMotion",
    "springify",
    "damping",
    "stiffness",
    "mass",
  ]) {
    chain[m] = () => chain;
  }
  return chain;
};

const MOCKS: Record<string, unknown> = {
  "react-native": {
    Platform: { OS: "ios", select: (m: Record<string, unknown>) => m.ios ?? m.default },
    StyleSheet: {
      create: <T extends Record<string, unknown>>(s: T) => s,
      flatten: (s: unknown) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : (s ?? {})),
      absoluteFill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
      hairlineWidth: 0.5,
    },
    View: MockView,
    Text: MockText,
    Pressable: MockPressable,
    Modal: MockModal,
    ScrollView: MockView,
    KeyboardAvoidingView: MockView,
    Keyboard: {
      dismiss: () => {
        keyboardDismissCalls++;
      },
    },
    BackHandler: {
      addEventListener: () => {
        backHandlerAdds++;
        return { remove: () => undefined };
      },
    },
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false,
      addEventListener: () => ({ remove: () => undefined }),
    },
    useColorScheme: () => "dark",
    Appearance: { getColorScheme: () => "dark", addChangeListener: () => ({ remove: () => undefined }) },
    PixelRatio: {
      get: () => 3,
      getFontScale: () => pixelRatioFontScale,
      roundToNearestPixel: (n: number) => n,
    },
    Dimensions: { get: () => currentWindow },
    useWindowDimensions: useMockWindowDimensions,
  },
  "react-native-reanimated": {
    default: { View: MockView },
    Easing: { bezier: () => (t: number) => t, linear: (t: number) => t },
    ReduceMotion: { System: "system", Never: "never", Always: "always" },
    interpolate: (v: number) => v,
    useSharedValue: (init: number) => {
      sharedValueCalls++;
      sharedValueInits.push(init);
      return { value: init };
    },
    useAnimatedStyle: (fn: () => unknown) => {
      animatedStyleCalls++;
      return fn();
    },
    useAnimatedReaction: () => undefined,
    withTiming: (toValue: number, _config?: unknown, cb?: (finished?: boolean) => void) => {
      if (cb) pendingTimingCallbacks.push(cb);
      return toValue;
    },
    withSpring: (toValue: number) => toValue,
    withDelay: (_ms: number, anim: unknown) => anim,
    cancelAnimation: () => undefined,
    FadeIn: mockAnimBuilder(),
    FadeInDown: mockAnimBuilder(),
    FadeInRight: mockAnimBuilder(),
    FadeOut: mockAnimBuilder(),
    FadeOutRight: mockAnimBuilder(),
    LinearTransition: mockAnimBuilder(),
    LayoutAnimationConfig: MockView,
  },
  "react-native-worklets": {
    scheduleOnRN: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args),
  },
  "react-native-gesture-handler": {
    GestureHandlerRootView: MockView,
    GestureDetector: ({ children }: { children?: ReactNode }) => createElement(MockView, null, children),
    Gesture: {
      Pan: () => {
        panGestureCalls++;
        const chain = {
          activeOffsetY: () => chain,
          failOffsetX: () => chain,
          onUpdate: () => chain,
          onEnd: () => chain,
        };
        return chain;
      },
    },
  },
  "react-native-gesture-handler/ReanimatedSwipeable": {
    default: ({ children }: { children?: ReactNode }) => {
      swipeableRenders++;
      return createElement("div", { "data-mock": "swipeable" }, children);
    },
    SwipeDirection: { LEFT: "left", RIGHT: "right" },
  },
  "react-native-safe-area-context": {
    useSafeAreaInsets: () => ({ top: 44, bottom: 34, left: 0, right: 0 }),
    SafeAreaInsetsContext: createContext({ top: 44, bottom: 34, left: 0, right: 0 }),
  },
  "react-i18next": {
    useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }),
  },
  "@/lib/breadcrumbs": { recordAction: () => undefined },
  "@/ui/device": { PAD: false, DUO: false },
  "expo-blur": { BlurView: MockView, BlurTargetView: MockView },
  "expo-glass-effect": { GlassView: MockView, isLiquidGlassAvailable: () => false },
  "expo-constants": { default: {} },
  "expo-secure-store": {
    getItem: () => null,
    setItem: () => undefined,
    getItemAsync: async () => null,
    setItemAsync: async () => undefined,
    deleteItemAsync: async () => undefined,
  },
  "expo-system-ui": { setBackgroundColorAsync: async () => undefined },
  "expo-modules-core": {
    EventEmitter: class {},
    requireNativeModule: () => ({}),
    requireOptionalNativeModule: () => null,
  },
  "expo-haptics": {
    selectionAsync: async () => undefined,
    impactAsync: async () => undefined,
    notificationAsync: async () => undefined,
    ImpactFeedbackStyle: { Light: 0, Medium: 1, Heavy: 2 },
    NotificationFeedbackType: { Success: 0, Warning: 1, Error: 2 },
  },
  "expo-linear-gradient": { LinearGradient: MockView },
  "react-native-svg": {
    default: MockView,
    Svg: MockView,
    Path: MockView,
    Circle: MockView,
    Rect: MockView,
    G: MockView,
  },
};

/**
 * Compiles one mobile component module in isolation (without touching Bun's global module cache via `mock.module`) so
 * single-process test runs never collide with other test files' partial mocks.
 */
async function loadIsolated<T>(relPath: string): Promise<T> {
  const res = await Bun.build({
    entrypoints: [join(MOBILE, relPath)],
    format: "cjs",
    target: "node",
    tsconfig: join(MOBILE, "tsconfig.json"),
    external: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", ...Object.keys(MOCKS)],
  });
  const out = res.outputs[0];
  if (!res.success || !out) {
    throw new Error(res.logs.map((l) => l.message).join("\n"));
  }
  const code = await out.text();
  const mod = { exports: {} as T };
  const localRequire = (spec: string) => {
    if (spec in MOCKS) return { __esModule: true, ...(MOCKS[spec] as Record<string, unknown>) };
    if (spec === "react") return React;
    if (spec === "react/jsx-runtime") return jsxRuntime;
    if (spec === "react/jsx-dev-runtime") return jsxDevRuntime;
    return mobileRequire(spec);
  };
  new Function("require", "module", "exports", code)(localRequire, mod, mod.exports);
  return mod.exports;
}

const textScaleMod = await loadIsolated<typeof import("../src/ui/text-scale")>("src/ui/text-scale.tsx");
const pressMod = await loadIsolated<typeof import("../src/ui/motion/press")>("src/ui/motion/press.tsx");
const sheetMod = await loadIsolated<typeof import("../src/ui/Sheet")>("src/ui/Sheet.tsx");
const menuMod = await loadIsolated<typeof import("../src/ui/FloatingMenu")>("src/ui/FloatingMenu.tsx");
const swipeMod = await loadIsolated<typeof import("../src/ui/SwipeRow")>("src/ui/SwipeRow.tsx");

const { TextScaleProvider, useFontScale, useSystemFontScale } = textScaleMod;
const { PressDepth, PressRim } = pressMod;
const { Sheet } = sheetMod;
const { FloatingMenu } = menuMod;
const { SwipeRow } = swipeMod;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function mount(node: ReactNode) {
  if (!host) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  return act(async () => {
    root?.render(node);
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  dimListeners.clear();
  dimHookSubscriptions = 0;
  keyboardDismissCalls = 0;
  backHandlerAdds = 0;
  sharedValueCalls = 0;
  animatedStyleCalls = 0;
  panGestureCalls = 0;
  swipeableRenders = 0;
  sharedValueInits.length = 0;
  pendingTimingCallbacks.length = 0;
  currentWindow = { width: 390, height: 844, scale: 3, fontScale: 1.25 };
  pixelRatioFontScale = 1.15;
});

describe("TextScaleProvider and useFontScale context isolation", () => {
  test("hoists one window listener across 50 consumers and triggers 0 re-renders on width/height resizes", async () => {
    let consumerRenders = 0;
    let lastCombined = 0;
    let lastSystem = 0;

    const Row = memo(function Row() {
      consumerRenders++;
      lastCombined = useFontScale();
      lastSystem = useSystemFontScale();
      return createElement("span", null, `${lastCombined}`);
    });

    const StableList = memo(function StableList() {
      return createElement(
        "div",
        null,
        Array.from({ length: 50 }, (_, i) => createElement(Row, { key: i })),
      );
    });

    await mount(createElement(TextScaleProvider, { size: "lg" } as never, createElement(StableList)));

    expect(dimHookSubscriptions).toBe(1);
    expect(consumerRenders).toBe(50);
    expect(lastSystem).toBe(1.25);
    expect(lastCombined).toBeCloseTo(1.25 * APP_TEXT_SCALE.lg, 6);

    // Simulate 10 rotation / split-screen / keyboard width+height resizes while fontScale stays unchanged.
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        setWindow({ width: 390 + i * 20, height: 844 - i * 30 });
      });
    }
    expect(consumerRenders).toBe(50);

    // Changing actual fontScale propagates immediately to consumers.
    await act(async () => {
      setWindow({ fontScale: 1.5 });
    });
    expect(consumerRenders).toBe(100);
    expect(lastSystem).toBe(1.5);
    expect(lastCombined).toBeCloseTo(1.5 * APP_TEXT_SCALE.lg, 6);
  });

  test("falls back cleanly to PixelRatio.getFontScale() outside TextScaleProvider", async () => {
    pixelRatioFontScale = 1.4;
    let combined = 0;
    let system = 0;
    function Standalone() {
      combined = useFontScale();
      system = useSystemFontScale();
      return null;
    }
    await mount(createElement(Standalone));
    expect(dimHookSubscriptions).toBe(0);
    expect(system).toBe(1.4);
    expect(combined).toBe(1.4);
  });
});

describe("zero-hook gating for closed Sheet, FloatingMenu, static PressRim, and empty SwipeRow", () => {
  test("closed Sheet runs 0 modal/reanimated/gesture/window hooks, then opens, closes, and fires onGone after GONE_MS", async () => {
    let gone = 0;
    const onClose = () => undefined;
    const onGone = () => {
      gone++;
    };

    // Closed mount + parent re-render: 0 heavy hooks.
    await mount(createElement(Sheet, { open: false, onClose, onGone }, createElement("span", null, "body")));
    await mount(createElement(Sheet, { open: false, onClose, onGone }, createElement("span", null, "body-2")));
    expect(dimHookSubscriptions).toBe(0);
    expect(sharedValueCalls).toBe(0);
    expect(animatedStyleCalls).toBe(0);
    expect(panGestureCalls).toBe(0);
    expect(keyboardDismissCalls).toBe(0);
    expect(host?.querySelector('[data-mock="modal"]')).toBeNull();

    // Opening mounts modal hooks (SheetModal + PaneWidth) and dismisses keyboard once.
    await mount(createElement(Sheet, { open: true, onClose, onGone }, createElement("span", null, "body")));
    expect(dimHookSubscriptions).toBeGreaterThan(0);
    expect(sharedValueCalls).toBeGreaterThan(0);
    expect(panGestureCalls).toBe(1);
    expect(keyboardDismissCalls).toBe(1);
    expect(host?.querySelector('[data-mock="modal"]')).not.toBeNull();

    // Closing starts exit timing; finishing timing unmounts modal and fires onGone after GONE_MS (80ms).
    pendingTimingCallbacks.length = 0;
    await mount(createElement(Sheet, { open: false, onClose, onGone }, createElement("span", null, "body")));
    expect(pendingTimingCallbacks.length).toBeGreaterThan(0);
    await act(async () => {
      const done = pendingTimingCallbacks.pop();
      done?.(true);
    });
    expect(host?.querySelector('[data-mock="modal"]')).toBeNull();
    expect(gone).toBe(0);

    await act(async () => void (await Bun.sleep(110)));
    expect(gone).toBe(1);

    // Once inactive, further closed re-renders run 0 new modal hooks.
    const svBefore = sharedValueCalls;
    const asBefore = animatedStyleCalls;
    await mount(createElement(Sheet, { open: false, onClose, onGone }, createElement("span", null, "body-3")));
    expect(sharedValueCalls).toBe(svBefore);
    expect(animatedStyleCalls).toBe(asBefore);
  });

  test("reopening Sheet before GONE_MS cancels pending onGone", async () => {
    let gone = 0;
    const onClose = () => undefined;
    const onGone = () => {
      gone++;
    };
    await mount(createElement(Sheet, { open: true, onClose, onGone }, createElement("span", null, "a")));
    pendingTimingCallbacks.length = 0;
    await mount(createElement(Sheet, { open: false, onClose, onGone }, createElement("span", null, "a")));
    await act(async () => {
      pendingTimingCallbacks.pop()?.(true);
    });
    await act(async () => void (await Bun.sleep(20)));
    // Reopen before 80ms elapses.
    await mount(createElement(Sheet, { open: true, onClose, onGone }, createElement("span", null, "a")));
    await act(async () => void (await Bun.sleep(110)));
    expect(gone).toBe(0);
    expect(host?.querySelector('[data-mock="modal"]')).not.toBeNull();
  });

  test("closed FloatingMenu registers 0 Reanimated worklets, animates from 0 when opened, and runs picked action after GONE_MS", async () => {
    let picked = 0;
    let closed = 0;
    const groups = [
      {
        key: "g1",
        items: [
          {
            key: "i1",
            label: "Action",
            onPress: () => {
              picked++;
            },
          },
        ],
      },
    ];
    const renderMenus = (openFirst: boolean) =>
      createElement(
        "div",
        null,
        createElement(FloatingMenu, {
          key: "m1",
          open: openFirst,
          onClose: () => {
            closed++;
          },
          anchor: "top-right",
          groups,
        }),
        createElement(FloatingMenu, { key: "m2", open: false, onClose: () => undefined, anchor: "top-center", groups }),
        createElement(FloatingMenu, {
          key: "m3",
          open: false,
          onClose: () => undefined,
          anchor: "bottom-left",
          groups,
        }),
      );

    // 3 closed menus: 0 shared values, 0 animated styles, 0 BackHandler subscriptions.
    await mount(renderMenus(false));
    expect(sharedValueCalls).toBe(0);
    expect(animatedStyleCalls).toBe(0);
    expect(backHandlerAdds).toBe(0);

    // Opening menu 1 initializes progress at 0 (for 0→1 spring) and mounts only 1 menu.
    await mount(renderMenus(true));
    expect(sharedValueCalls).toBe(1);
    expect(sharedValueInits).toEqual([0]);
    expect(animatedStyleCalls).toBe(2);
    expect(host?.querySelector('[data-mock="modal"]')).not.toBeNull();

    // Tap item -> closes -> finishes close timing -> fires item.onPress after GONE_MS -> tears down inner modal.
    const actionBtn = host?.querySelector('button[aria-label="Action"]') as HTMLButtonElement | null;
    expect(actionBtn).not.toBeNull();
    await act(async () => {
      actionBtn?.click();
    });
    expect(closed).toBe(1);
    expect(picked).toBe(0);

    pendingTimingCallbacks.length = 0;
    await mount(renderMenus(false));
    await act(async () => {
      pendingTimingCallbacks.pop()?.(true);
    });
    expect(picked).toBe(0);
    await act(async () => void (await Bun.sleep(110)));
    expect(picked).toBe(1);

    // Closed again: further renders run 0 animated styles.
    const asBefore = animatedStyleCalls;
    await mount(renderMenus(false));
    expect(animatedStyleCalls).toBe(asBefore);
  });

  test("static PressRim outside PressDepth registers 0 UI worklets, while PressRim inside PressDepth registers 1", async () => {
    await mount(
      createElement(
        "div",
        null,
        Array.from({ length: 20 }, (_, i) => createElement(PressRim, { key: i, radius: 18, scheme: "dark" })),
      ),
    );
    expect(animatedStyleCalls).toBe(0);

    const depth = { value: 0.5 } as never;
    await mount(
      createElement(PressDepth.Provider, { value: depth }, createElement(PressRim, { radius: 18, scheme: "dark" })),
    );
    expect(animatedStyleCalls).toBe(1);
  });

  test("empty SwipeRow short-circuits with 0 Reanimated/Swipeable hooks and cleanly activates when actions appear", async () => {
    await mount(createElement(SwipeRow, null as never, createElement("span", null, "row-content")));
    expect(sharedValueCalls).toBe(0);
    expect(swipeableRenders).toBe(0);
    expect(host?.textContent).toContain("row-content");

    await mount(createElement(SwipeRow, { left: [], right: [] } as never, createElement("span", null, "row-empty")));
    expect(sharedValueCalls).toBe(0);
    expect(swipeableRenders).toBe(0);

    // Adding an action later mounts SwipeRowActive without any Rules-of-Hooks violation.
    const action = { label: "Pin", icon: "pin" as const, color: "#000", ink: "#fff", onAction: () => undefined };
    await mount(createElement(SwipeRow, { left: action } as never, createElement("span", null, "row-active")));
    expect(sharedValueCalls).toBe(1);
    expect(swipeableRenders).toBe(1);
  });
});
