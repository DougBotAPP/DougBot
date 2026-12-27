import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

(globalThis as Record<string, unknown>).__DEV__ = false;
setupDom();

import type { SearchHit } from "@dougbot/client";
import * as React from "react";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { machineOfAgents } from "../../src/features/queue/logic";

const MOBILE = join(import.meta.dir, "../..");
const mobileRequire = createRequire(join(MOBILE, "package.json"));
const jsxRuntime = mobileRequire("react/jsx-runtime");
const jsxDevRuntime = mobileRequire("react/jsx-dev-runtime");

let searchContextMountCount = 0;
let searchContextToggleCount = 0;
let directoryHookCalls = 0;
let liveBotStateCalls = 0;
const liveBotStateIds: Array<string | null | undefined> = [];

const MockView = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
const MockText = ({ children }: { children?: ReactNode }) => createElement("span", null, children);
const MockButton = ({ label, onPress }: { label: string; onPress?: () => void }) =>
  createElement("button", { type: "button", onClick: onPress }, label);

const fakeDir = {
  agents: [],
  agentById: new Map(),
  anyAgent: (id: string) => ({ id, name: `Agent ${id}` }),
  memberById: new Map(),
  memberByHandle: new Map(),
  loading: false,
  nameOf: (who: { id: string | null } | null | undefined) => (who?.id ? `User ${who.id}` : ""),
};

const MOCKS: Record<string, unknown> = {
  "react-native": {
    Platform: { OS: "ios", select: (m: Record<string, unknown>) => m.ios ?? m.default },
    StyleSheet: {
      create: <T extends Record<string, unknown>>(s: T) => s,
      flatten: (s: unknown) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : (s ?? {})),
      absoluteFill: {},
      hairlineWidth: 0.5,
    },
    View: MockView,
    Text: MockText,
    Pressable: MockView,
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
    PixelRatio: { get: () => 3, getFontScale: () => 1, roundToNearestPixel: (n: number) => n },
  },
  "react-native-reanimated": { default: { View: MockView } },
  "react-i18next": { useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }) },
  "@dougbot/client/lib/search-context": {
    useSearchContext: (_t: unknown, _orgId: string, _hit: SearchHit) => {
      searchContextMountCount++;
      return {
        expanded: false,
        toggle: () => {
          searchContextToggleCount++;
        },
        before: null,
        after: null,
        status: null,
        retry: null,
      };
    },
  },
  "@/ui": {
    AgentAvatar: () => createElement("span", { "data-mock": "agent-avatar" }),
    PersonAvatar: () => createElement("span", { "data-mock": "person-avatar" }),
    WithPresence: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
    Button: MockButton,
    GROUPED_ROW: { minHeight: 46, padX: 14, padY: 12, tallPadY: 12.5 },
    GroupedList: MockView,
    Text: MockText,
  },
  "@/ui/navigation": { router: { push: () => undefined } },
  "@/ui/motion/light": { useOpenMotion: () => ({ in: undefined, out: undefined, slide: undefined }) },
  "@/agent/AgentAvatar": { wearsDougLogo: () => false },
  "@/agent/bot-live-state": {
    useAgentLiveBotState: (agentId: string | null | undefined) => {
      liveBotStateCalls++;
      liveBotStateIds.push(agentId);
      return null;
    },
  },
  "../shared/hooks": {
    useDirectory: () => {
      directoryHookCalls++;
      return fakeDir;
    },
    useOrgId: () => "org-1",
    useWhen: () => ({ short: () => "10:00", time: () => "10:00", day: () => "today", locale: "en" }),
  },
  "./hooks": {
    useDirectory: () => {
      directoryHookCalls++;
      return fakeDir;
    },
    useOrgId: () => "org-1",
    useWhen: () => ({ short: () => "10:00", time: () => "10:00", day: () => "today", locale: "en" }),
  },
  "./photo": { usePersonPhoto: () => null },
  "./SheetHost": { useSheetIfAny: () => null },
  "../shared/parts": {
    ActionRow: ({ leading, item }: { leading?: ReactNode; item: { label: string } }) =>
      createElement("div", { "data-mock": "action-row" }, leading, createElement("span", null, item.label)),
    Tile: () => createElement("span", null, "tile"),
  },
  "../status/hooks": {
    usePresenceOf: () => ({ agent: () => null, person: () => null }),
  },
  "expo-modules-core": {
    EventEmitter: class {},
    requireNativeModule: () => ({}),
    requireOptionalNativeModule: () => null,
  },
};

/**
 * Compiles one mobile feature module in isolation (without `mock.module`) so single-process `bun test` runs never
 * collide with other test files' partial mocks.
 */
async function loadIsolated<T>(relPath: string, extraMocks: Record<string, unknown> = {}): Promise<T> {
  const allMocks = { ...MOCKS, ...extraMocks };
  const res = await Bun.build({
    entrypoints: [join(MOBILE, relPath)],
    format: "cjs",
    target: "node",
    tsconfig: join(MOBILE, "tsconfig.json"),
    external: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "expo", "expo-*", ...Object.keys(allMocks)],
    plugins: [
      {
        name: "mock-external",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) =>
            args.path in allMocks ? { path: args.path, external: true } : undefined,
          );
        },
      },
    ],
  });
  const out = res.outputs[0];
  if (!res.success || !out) {
    throw new Error(res.logs.map((l) => l.message).join("\n"));
  }
  const code = await out.text();
  const mod = { exports: {} as T };
  const localRequire = (spec: string) => {
    if (spec in allMocks) return { __esModule: true, ...(allMocks[spec] as Record<string, unknown>) };
    if (spec.startsWith("expo")) return { __esModule: true, default: {} };
    if (spec === "react") return React;
    if (spec === "react/jsx-runtime") return jsxRuntime;
    if (spec === "react/jsx-dev-runtime") return jsxDevRuntime;
    return mobileRequire(spec);
  };
  new Function("require", "module", "exports", code)(localRequire, mod, mod.exports);
  return mod.exports;
}

const faceMod = await loadIsolated<typeof import("../../src/features/shared/Face")>("src/features/shared/Face.tsx");
const msgResultsMod = await loadIsolated<typeof import("../../src/features/search/MessageResults")>(
  "src/features/search/MessageResults.tsx",
  { "../shared/Face": faceMod },
);

const { MessageResults } = msgResultsMod;
const { AgentFace, FaceDirectoryProvider } = faceMod;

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
  searchContextMountCount = 0;
  searchContextToggleCount = 0;
  directoryHookCalls = 0;
  liveBotStateCalls = 0;
  liveBotStateIds.length = 0;
});

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../", rel), "utf8");

describe("Search observer gating & hoisted Face directory", () => {
  test("MessageResults mounts 0 useSearchContext observers and 1 shared useDirectory across 50 hits until expanded", async () => {
    const hits: SearchHit[] = Array.from({ length: 50 }, (_, i) => ({
      kind: "message",
      sourceId: `src-${i}`,
      messageId: `msg-${i}`,
      channelIds: ["ch-1"],
      title: `Message ${i}`,
      snippet: `Snippet ${i}`,
      createdAt: "2026-10-01T10:00:00Z",
      author: { type: "person", id: `u-${i}`, name: `Member ${i}` },
    })) as unknown as SearchHit[];

    await mount(createElement(MessageResults, { hits, terms: ["test"], onPick: () => undefined }));

    expect(searchContextMountCount).toBe(0);
    expect(directoryHookCalls).toBe(1);

    // Expanding a single hit mounts useSearchContext ONLY for that hit and triggers its initial toggle.
    const showButtons = host?.querySelectorAll("button") ?? [];
    const firstShow = [...showButtons].find((b) => b.textContent === "searchPage.context.show");
    expect(firstShow).toBeDefined();
    await act(async () => {
      firstShow?.click();
    });
    expect(searchContextMountCount).toBe(1);
    expect(searchContextToggleCount).toBe(1);

    // Collapsing unmounts ExpandedContext back to 0 active observers.
    const hideBtn = [...(host?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent === "searchPage.context.hide",
    );
    expect(hideBtn).toBeDefined();
    await act(async () => {
      hideBtn?.click();
    });
    expect(searchContextMountCount).toBe(1);
  });

  test("AgentFace registers 0 streaming listeners when estado or bodyless is set, and subscribes otherwise", async () => {
    await mount(
      createElement(
        FaceDirectoryProvider,
        { dir: fakeDir as never } as never,
        createElement(AgentFace, { agentId: "a-1", size: 32, estado: "ok" }),
        createElement(AgentFace, { agentId: "a-2", size: 32, bodyless: true }),
        createElement(AgentFace, { agentId: null, size: 32 }),
      ),
    );
    expect(liveBotStateCalls).toBe(0);
    expect(directoryHookCalls).toBe(0);

    await mount(
      createElement(
        FaceDirectoryProvider,
        { dir: fakeDir as never } as never,
        createElement(AgentFace, { agentId: "a-3", size: 32, channelId: "ch-9" }),
      ),
    );
    expect(liveBotStateCalls).toBe(1);
    expect(liveBotStateIds).toEqual(["a-3"]);
  });
});

describe("queue/logic.ts machineOfAgents O(M*K + A) exact precedence", () => {
  const reference = (
    machines: readonly { id: string; agents: readonly { id: string }[] }[] | undefined,
    agentIds: readonly string[],
  ): string | null => {
    for (const id of agentIds) {
      const m = machines?.find((x) => x.agents.some((a) => a.id === id));
      if (m) return m.id;
    }
    return null;
  };

  test("preserves primary agentIds order and secondary machines order for ties, duplicates, and single-agent fast path", () => {
    const machines = [
      { id: "m-1", agents: [{ id: "a-3" }, { id: "a-2" }] },
      { id: "m-2", agents: [{ id: "a-1" }, { id: "a-2" }] },
      { id: "m-3", agents: [{ id: "a-1" }] },
    ];
    // Primary precedence: a-1 (index 0) on m-2 beats a-3 (index 1) on m-1; secondary precedence: m-2 beats m-3.
    expect(machineOfAgents(machines, ["a-1", "a-3"])).toBe("m-2");
    // Duplicate agentIds: earliest occurrence defines precedence.
    expect(machineOfAgents(machines, ["missing", "a-2", "a-1", "a-2"])).toBe("m-1");
    // Single-agent fast path.
    expect(machineOfAgents(machines, ["a-1"])).toBe("m-2");
    expect(machineOfAgents(machines, ["absent"])).toBeNull();
    // Empty and undefined inputs.
    expect(machineOfAgents([], ["a-1"])).toBeNull();
    expect(machineOfAgents(machines, [])).toBeNull();
    expect(machineOfAgents(undefined, ["a-1"])).toBeNull();
  });

  test("matches triple-nested reference across 500 deterministic randomized cases", () => {
    let seed = 0x51a7c3;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };
    const pool = Array.from({ length: 18 }, (_, i) => `ag-${i}`);
    for (let trial = 0; trial < 500; trial++) {
      const mCount = next() % 8;
      const machines = Array.from({ length: mCount }, (_, mi) => {
        const kCount = next() % 8;
        return {
          id: `mac-${mi}`,
          agents: Array.from({ length: kCount }, () => ({ id: pool[next() % pool.length] as string })),
        };
      });
      const aCount = next() % 12;
      const agentIds = Array.from({ length: aCount }, () => pool[next() % pool.length] as string);
      expect(machineOfAgents(machines, agentIds)).toBe(reference(machines, agentIds));
    }
  });
});

describe("structural performance invariants across mobile screens and iOS TalkEntryModule", () => {
  test("TalkEntryModule.swift uses deterministic sortedKeys JSON and dispatches UserDefaults + XPC off JS thread", () => {
    const swift = src("modules/talk-entry/ios/TalkEntryModule.swift");
    expect(swift).toContain("options: [.sortedKeys]");
    expect(swift).toContain("DispatchQueue.global(qos: .utility).async");
    const asyncIdx = swift.indexOf("DispatchQueue.global(qos: .utility).async");
    expect(swift.indexOf("WidgetCenter.shared.reloadAllTimelines()")).toBeGreaterThan(asyncIdx);
    expect(swift.indexOf("ControlCenter.shared.reloadAllControls()")).toBeGreaterThan(asyncIdx);
    expect(swift.indexOf('NSClassFromString("DougTalkBridge")')).toBeGreaterThan(asyncIdx);
  });

  test("SearchResults, SearchFilters, SearchScreen, Chip, AddWidgetSheet, and high-traffic lists keep memoization invariants", () => {
    const chip = src("src/ui/Chip.tsx");
    expect(chip).toContain("useSystemFontScale()");
    expect(chip).toContain("export const Chip = memo(");
    expect(chip).not.toContain("useWindowDimensions");

    const addWidget = src("src/features/home/AddWidgetSheet.tsx");
    expect(addWidget).toContain("onGone={handleGone}");
    expect(addWidget).toContain("function AddWidgetSheetBody(");

    const searchResults = src("src/features/search/SearchResults.tsx");
    expect(searchResults).toContain("const channelById = useMemo(");
    expect(searchResults).toContain("<FaceDirectoryProvider dir={dir}>");
    expect(searchResults).toContain("const terms = useMemo(() => searchTerms(q), [q])");

    const searchFilters = src("src/features/search/SearchFilters.tsx");
    expect(searchFilters).toContain("const placeById = useMemo(");
    expect(searchFilters).toContain("const groups = useMemo(() => groupHitsByPlace(list), [list])");

    const searchScreen = src("src/features/search/SearchScreen.tsx");
    expect(searchScreen).toContain("cancelRef.current();");
    expect(searchScreen).toContain("}, [activeBack]);");

    const issueActivity = src("src/features/issues/IssueActivity.tsx");
    expect(issueActivity).toContain("const ACTIVITY_FADE =");
    expect(issueActivity).toContain("const ActivityRow = memo(");
    expect(issueActivity).toContain("<FaceDirectoryProvider dir={dir}>");

    const accountPage = src("src/features/me/AccountPage.tsx");
    expect(accountPage).toContain("const zoneKeyExtractor =");
    expect(accountPage).toContain("const ZoneRow = memo(");
    expect(accountPage).toContain("getItemLayout={getItemLayout}");

    const slides = src("src/features/live-files/slides/SlidesScreen.tsx");
    expect(slides).toContain("const slideKeyExtractor =");
    expect(slides).toContain("getItemLayout={getSlideLayout}");
    expect(slides).toContain("renderItem={renderSlideItem}");

    const mail = src("src/features/agents/AgentMailScreen.tsx");
    expect(mail).toContain("const MessageRow = memo(");
    expect(mail).toContain("const openMessage = useCallback(");

    const files = src("src/features/files/MessageFiles.tsx");
    expect(files).toContain("export const MessageFiles = memo(");
    expect(files).toContain("const genSlides = useMemo<GenSlide[] | null>(");
  });
});
