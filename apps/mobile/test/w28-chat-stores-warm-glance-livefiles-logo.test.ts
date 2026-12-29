import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message, MessageReceipt } from "@dougbot/client";
import { setupDom } from "@dougbot/ui/testing/dom";
import React, { act, createElement, type ReactNode, useState } from "react";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import * as jsxRuntime from "react/jsx-runtime";
import { createRoot, type Root } from "react-dom/client";
import { createStickerStage } from "../src/agent/sticker-stage";
import { markRowId, receiptRows } from "../src/features/chat/agent-receipts";
import { AskStore, mayAsk, type PendingAsk } from "../src/features/chat/ask-store";
import { createConversationWarmer, type WarmRuntime } from "../src/features/chat/warm";
import { adjustmentsHref, editorNow, portalAdjusting } from "../src/features/chats/glance";
import { fileAgentId } from "../src/features/live-files/talk/logic";
import { PHOTO_MAX_BASE64, photoContentType } from "../src/features/me/logic";

setupDom();

const SRC_ROOT = join(import.meta.dir, "../src");

/**
 * Loads a single mobile TS/TSX file in an isolated CJS scope with per-test mocks — zero global `mock.module`
 * pollution across the shared Bun test process.
 */
async function loadIsolatedCjs(relPath: string, mocks: Record<string, unknown>): Promise<Record<string, unknown>> {
  const entry = join(SRC_ROOT, relPath);
  const built = await Bun.build({
    entrypoints: [entry],
    target: "node",
    format: "cjs",
    external: ["*"],
  });
  if (!built.success) {
    throw new Error(`Bun.build failed for ${relPath}: ${built.logs.map((l) => l.message).join("; ")}`);
  }
  const output = built.outputs[0];
  if (!output) throw new Error(`Bun.build produced no output for ${relPath}`);
  const code = await output.text();
  const mod = { exports: {} as Record<string, unknown> };
  const localRequire = (id: string) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id === "react/jsx-dev-runtime") return jsxDevRuntime;
    if (id in mocks) return mocks[id];
    throw new Error(`Unmocked require(${JSON.stringify(id)}) from ${relPath}`);
  };
  const fn = new Function("exports", "require", "module", "__filename", "__dirname", code);
  fn(mod.exports, localRequire, mod, entry, join(entry, ".."));
  return mod.exports;
}

const activeRoots: Root[] = [];
afterEach(async () => {
  while (activeRoots.length > 0) {
    const r = activeRoots.pop();
    await act(async () => r?.unmount());
  }
});

function mountRoot(): Root {
  const root = createRoot(document.createElement("div"));
  activeRoots.push(root);
  return root;
}

describe("AskStore and mayAsk invariants", () => {
  const makeAsk = (id: string, order: number, over: Partial<PendingAsk> = {}): PendingAsk => ({
    id,
    kind: "approval",
    agentId: "dev",
    what: `Action ${id}`,
    messageId: `m-${id}`,
    order,
    ...over,
  });

  test("single-pass update matches filter+sort parity including equal-order tie-breaking", () => {
    const store = new AskStore();
    const items = [
      makeAsk("late", 9),
      makeAsk("tie-first", 2),
      makeAsk("tie-second", 2),
      makeAsk("visible", 1),
      makeAsk("tie-third", 2),
      makeAsk("early", 0),
    ];
    for (const item of items) store.put(item);

    // Before first measurement nothing is reported away.
    expect(store.getAway()).toBeNull();

    // Tie-breaking preserves insertion order (tie-first beats tie-second and tie-third).
    store.setHidden(["late", "tie-first", "tie-second", "tie-third"]);
    expect(store.getAway()).toEqual({ ask: items[1], more: 3 });

    // Adding an even earlier hidden ask picks it.
    store.setHidden(["late", "tie-first", "tie-second", "tie-third", "early"]);
    expect(store.getAway()).toEqual({ ask: items[5], more: 4 });

    // Dropping the earliest advances to tie-first (exact stable-sort order).
    store.drop("early");
    expect(store.getAway()).toEqual({ ask: items[1], more: 3 });

    // Dropping tie-first advances to tie-second.
    store.settle("tie-first");
    expect(store.getAway()).toEqual({ ask: items[2], more: 2 });

    // Clearing hidden empties away; repeated empty setHidden does not notify listeners.
    let heard = 0;
    const off = store.subscribe(() => {
      heard += 1;
    });
    store.setHidden([]);
    expect(store.getAway()).toBeNull();
    expect(heard).toBe(1);
    store.setHidden([]);
    store.setHidden(new Set());
    expect(heard).toBe(1);

    // Set and duplicate-containing arrays trigger only on real set changes.
    store.setHidden(["late", "late"]);
    expect(heard).toBe(2);
    expect(store.getAway()).toEqual({ ask: items[0], more: 0 });
    store.setHidden(new Set(["late"]));
    store.setHidden(["late"]);
    expect(heard).toBe(2);
    off();
  });

  test("mayAsk matches every request meta key directly and rejects non-agent or falsy values", () => {
    const agent = { type: "agent" as const, id: "dev" };
    const person = { type: "person" as const, id: "u1" };
    const keys = [
      "approvalId",
      "question",
      "secretRequest",
      "browserHandoff",
      "actionCard",
      "proposalId",
      "memoryUpdates",
    ] as const;

    for (const key of keys) {
      expect(mayAsk({ author: agent, meta: { [key]: "val" } })).toBe(true);
      expect(mayAsk({ author: agent, meta: { [key]: { id: "x" } } })).toBe(true);
      expect(mayAsk({ author: agent, meta: { [key]: "" } })).toBe(false);
      expect(mayAsk({ author: agent, meta: { [key]: null } })).toBe(false);
      expect(mayAsk({ author: agent, meta: { [key]: undefined } })).toBe(false);
      expect(mayAsk({ author: person, meta: { [key]: "val" } })).toBe(false);
    }
    expect(mayAsk({ author: agent, meta: undefined })).toBe(false);
    expect(mayAsk({ author: agent, meta: { consulted: [], runId: "r1" } })).toBe(false);
  });
});

describe("agent-receipts reverse markRowId and Set-backed receiptRows", () => {
  const makeMsg = (id: string, body = "hi", meta?: Record<string, unknown>): Message =>
    ({
      id,
      body,
      meta,
      author: { type: "person", id: "u1" },
      mentionedAgentIds: [],
      createdAt: "2026-12-01T00:00:00Z",
    }) as unknown as Message;

  test("markRowId reverse scan matches head-to-tail semantics on 2,000 rows including grouped turns", () => {
    const rows: { kind: string; message?: Message; grouped?: boolean }[] = [{ kind: "day" }];
    for (let i = 0; i < 2_000; i++) {
      rows.push({
        kind: "message",
        grouped: i % 4 !== 0,
        message: makeMsg(`m${i}`, i === 1_999 ? "" : `body ${i}`, i === 1_998 ? { choiceReply: true } : undefined),
      });
    }
    const refMarkRowId = (id: string, look: { faces: boolean; bubbles: boolean }) => {
      let at = rows.findIndex((r) => r.kind === "message" && r.message?.id === id);
      if (at < 0) return null;
      const m = rows[at]?.message;
      const bubbled = look.bubbles && Boolean(m?.body) && !m?.meta?.choiceReply;
      if (!look.faces && !bubbled) while (at > 0 && rows[at]?.grouped && rows[at - 1]?.kind === "message") at--;
      return rows[at]?.message?.id ?? null;
    };

    const looks = [
      { faces: true, bubbles: false },
      { faces: false, bubbles: true },
      { faces: false, bubbles: false },
      { faces: true, bubbles: true },
    ];
    for (const id of ["m0", "m3", "m1000", "m1997", "m1998", "m1999", "missing"]) {
      for (const look of looks) {
        expect(markRowId(rows, id, look)).toBe(refMarkRowId(id, look));
      }
    }
    // Tail wordless grouped row in bubble look hands mark to its turn's head (m1996).
    expect(markRowId(rows, "m1999", { faces: false, bubbles: true })).toBe("m1996");
    // Choice reply grouped row in bubble look also hands mark to its turn's head (m1996).
    expect(markRowId(rows, "m1998", { faces: false, bubbles: true })).toBe("m1996");
  });

  test("receiptRows preserves exact phase precedence across 50 agents with reacted and referenced sets", () => {
    const agents: [string, MessageReceipt["agents"][number][1]][] = Array.from({ length: 50 }, (_, i) => [
      `agent-${i}`,
      i % 5 === 0 ? "handled" : i % 5 === 1 ? "picked" : "seen",
    ]);
    const reacted = Array.from({ length: 20 }, (_, i) => `agent-${i * 2}`);
    const referenced = Array.from({ length: 25 }, (_, i) => `agent-${i * 2 + 1}`);
    const receipt: MessageReceipt = { routed: true, agents, referenced };

    const rows = receiptRows(receipt, reacted);
    expect(rows).toHaveLength(50);
    for (let i = 0; i < 50; i++) {
      const id = `agent-${i}`;
      const basePhase = agents[i]?.[1] ?? "seen";
      const expectedPhase = reacted.includes(id)
        ? "reacted"
        : basePhase === "seen" && referenced.includes(id)
          ? "referenced"
          : basePhase;
      expect(rows[i]).toEqual({ agentId: id, phase: expectedPhase });
    }

    // Picking (not yet routed), empty, and undefined return empty arrays.
    expect(receiptRows(undefined)).toEqual([]);
    expect(receiptRows({ routed: false, picking: true, agents: [["ada", "seen"]] })).toEqual([]);
    expect(receiptRows({ routed: true, agents: [] })).toEqual([]);
  });
});

describe("warmConversation serialized scheduling and AppState gating", () => {
  const flushMicrotasks = async (turns = 4) => {
    for (let i = 0; i < turns; i++) await Promise.resolve();
  };

  function makeHarness(initialState = "active", withInteractions = true) {
    let currentState = initialState;
    let activeListeners = 0;
    const listeners = new Set<(state: string) => void>();
    let nextTimerId = 1;
    const timers = new Map<number, () => void>();
    let nextIdleId = 1;
    const idles = new Map<number, () => void>();
    let interactionTask: (() => void) | null = null;
    let interactionCanceled = 0;

    const runtime: WarmRuntime = {
      afterMs: 1500,
      appState: {
        get currentState() {
          return currentState;
        },
        addEventListener: (_type, cb) => {
          listeners.add(cb);
          activeListeners += 1;
          return {
            remove: () => {
              if (listeners.delete(cb)) activeListeners -= 1;
            },
          };
        },
      },
      interactionManager: withInteractions
        ? {
            runAfterInteractions: (task) => {
              interactionTask = task;
              return {
                cancel: () => {
                  if (interactionTask === task) {
                    interactionTask = null;
                    interactionCanceled += 1;
                  }
                },
              };
            },
          }
        : null,
      setTimeout: (fn) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        timers.delete(id as unknown as number);
      },
      requestIdle: (fn) => {
        const id = nextIdleId++;
        idles.set(id, fn);
        return id;
      },
      cancelIdle: (id) => {
        idles.delete(id);
      },
    };

    return {
      runtime,
      get activeListeners() {
        return activeListeners;
      },
      get pendingTimers() {
        return timers.size;
      },
      get pendingIdles() {
        return idles.size;
      },
      get hasInteraction() {
        return interactionTask !== null;
      },
      get interactionCanceled() {
        return interactionCanceled;
      },
      fireTimers() {
        for (const [id, fn] of [...timers]) {
          timers.delete(id);
          fn();
        }
      },
      fireInteraction() {
        const task = interactionTask;
        interactionTask = null;
        task?.();
      },
      fireIdleOne() {
        const first = idles.entries().next().value as [number, () => void] | undefined;
        if (!first) return false;
        idles.delete(first[0]);
        first[1]();
        return true;
      },
      setAppState(next: string) {
        currentState = next;
        for (const cb of [...listeners]) cb(next);
      },
    };
  }

  test("warms at most 1 module in flight, waits for interactions, pauses in background, and cleans up on completion", async () => {
    const h = makeHarness("active", true);
    let inFlight = 0;
    let maxInFlight = 0;
    let startedInBackground = 0;
    let completed = 0;
    const resolvers: (() => void)[] = [];
    const parts = Array.from({ length: 37 }, (_, i) => () => {
      if (h.runtime.appState?.currentState !== "active") startedInBackground += 1;
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      if (i === 5) {
        return new Promise<void>((_res, rej) => {
          resolvers.push(() => {
            inFlight -= 1;
            completed += 1;
            rej(new Error("simulated load failure"));
          });
        });
      }
      return new Promise<void>((res) => {
        resolvers.push(() => {
          inFlight -= 1;
          completed += 1;
          res();
        });
      });
    });

    const warm = createConversationWarmer(parts, h.runtime);
    const stop = warm();
    expect(h.activeListeners).toBe(1);
    expect(h.pendingTimers).toBe(1);
    expect(h.pendingIdles).toBe(0);

    // Timer fires -> waits on InteractionManager before scheduling idle.
    h.fireTimers();
    expect(h.hasInteraction).toBe(true);
    expect(h.pendingIdles).toBe(0);

    // Interaction settles -> schedules first idle callback.
    h.fireInteraction();
    expect(h.pendingIdles).toBe(1);

    // Run first idle -> launches part 0 ONLY; no second idle scheduled until part 0 settles!
    expect(h.fireIdleOne()).toBe(true);
    expect(inFlight).toBe(1);
    expect(maxInFlight).toBe(1);
    expect(h.pendingIdles).toBe(0);

    // Background while part 0 is in flight; when part 0 finishes, nothing new is scheduled.
    h.setAppState("background");
    resolvers.shift()?.();
    await flushMicrotasks();
    expect(inFlight).toBe(0);
    expect(h.pendingIdles).toBe(0);

    // Return to foreground -> resumes cleanly from part 1.
    h.setAppState("active");
    expect(h.pendingIdles).toBe(1);

    // Drain all remaining 36 parts (including rejecting part 5).
    let safety = 0;
    while ((h.pendingIdles > 0 || resolvers.length > 0) && safety < 200) {
      safety += 1;
      if (h.pendingIdles > 0) {
        h.fireIdleOne();
        expect(inFlight).toBeLessThanOrEqual(1);
      }
      if (resolvers.length > 0) {
        resolvers.shift()?.();
        await flushMicrotasks();
      }
    }

    expect(completed).toBe(37);
    expect(maxInFlight).toBe(1);
    expect(startedInBackground).toBe(0);
    // Natural completion tears down the AppState listener automatically.
    expect(h.activeListeners).toBe(0);
    stop();

    // Calling warm() again after completion is a zero-cost no-op.
    const stopAgain = warm();
    expect(h.activeListeners).toBe(0);
    expect(h.pendingTimers).toBe(0);
    stopAgain();
  });

  test("does not start while initially backgrounded, cancels interaction on stop, and serializes across stop/restart", async () => {
    const h = makeHarness("background", true);
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: (() => void)[] = [];
    const parts = Array.from({ length: 4 }, () => () => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      return new Promise<void>((res) => {
        resolvers.push(() => {
          inFlight -= 1;
          res();
        });
      });
    });

    const warm = createConversationWarmer(parts, h.runtime);
    const stop1 = warm();
    expect(h.pendingTimers).toBe(0);
    expect(h.pendingIdles).toBe(0);
    expect(h.activeListeners).toBe(1);

    // Become active -> timer -> interaction -> cancel via stop1.
    h.setAppState("active");
    expect(h.pendingTimers).toBe(1);
    h.fireTimers();
    expect(h.hasInteraction).toBe(true);
    stop1();
    expect(h.interactionCanceled).toBe(1);
    expect(h.activeListeners).toBe(0);

    // Restart -> start part 0 -> stop2 while part 0 still in flight -> restart stop3 before part 0 resolves.
    const stop2 = warm();
    h.fireTimers();
    h.fireInteraction();
    h.fireIdleOne();
    expect(inFlight).toBe(1);
    stop2();
    expect(h.activeListeners).toBe(0);

    const stop3 = warm();
    h.fireTimers();
    h.fireInteraction();
    h.fireIdleOne();
    // Part 0 is still in flight, so stop3 must wait for it instead of launching part 1 concurrently!
    expect(inFlight).toBe(1);
    expect(maxInFlight).toBe(1);

    resolvers.shift()?.();
    await flushMicrotasks();
    expect(h.pendingIdles).toBe(1);
    h.fireIdleOne();
    expect(inFlight).toBe(1);
    expect(maxInFlight).toBe(1);
    stop3();
    expect(h.activeListeners).toBe(0);
  });

  test("PARTS keeps every dynamic import entry intact", () => {
    const source = readFileSync(join(SRC_ROOT, "features/chat/warm.ts"), "utf8");
    const imports = [...source.matchAll(/\(\)\s*=>\s*import\("[^"]+"\)/g)];
    expect(imports.length).toBeGreaterThanOrEqual(37);
  });
});

describe("sticker-stage targeted subscribeId notifications", () => {
  test("notifies only changed sticker IDs across 100 stickers x 100 scroll ticks and notifies all on setCovered", () => {
    const stage = createStickerStage();
    const counts = new Map<string, number>();
    const unsubs: (() => void)[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `s${i}`;
      counts.set(id, 0);
      unsubs.push(
        stage.subscribeId(id, () => {
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }),
      );
    }

    // Initial 3 stickers enter view -> exactly 3 notifications.
    stage.setOnScreen(["s0", "s1", "s2"]);
    let total = 0;
    for (const n of counts.values()) total += n;
    expect(total).toBe(3);

    // Same set in different order -> 0 notifications.
    stage.setOnScreen(["s2", "s0", "s1"]);
    total = 0;
    for (const n of counts.values()) total += n;
    expect(total).toBe(3);

    // 100 sliding ticks (1 leaves, 1 enters each tick) -> exactly 200 targeted notifications (not 10,000!).
    for (const k of counts.keys()) counts.set(k, 0);
    for (let t = 1; t <= 100; t++) {
      stage.setOnScreen([`s${t % 100}`, `s${(t + 1) % 100}`, `s${(t + 2) % 100}`]);
    }
    total = 0;
    for (const n of counts.values()) total += n;
    expect(total).toBe(200);

    // Duplicate IDs do not fool unchanged detection: ["s0", "s0", "s0"] removes s1 and s2.
    stage.setOnScreen(["s0", "s1", "s2"]);
    for (const k of counts.keys()) counts.set(k, 0);
    stage.setOnScreen(["s0", "s0", "s0"]);
    expect(stage.isLive("s0")).toBe(true);
    expect(stage.isLive("s1")).toBe(false);
    expect(stage.isLive("s2")).toBe(false);
    expect(counts.get("s0")).toBe(0);
    expect(counts.get("s1")).toBe(1);
    expect(counts.get("s2")).toBe(1);

    // setCovered notifies every subscribed ID bucket once per flip, and is idempotent.
    for (const k of counts.keys()) counts.set(k, 0);
    stage.setCovered(true);
    for (const n of counts.values()) expect(n).toBe(1);
    stage.setCovered(true);
    for (const n of counts.values()) expect(n).toBe(1);
    stage.setCovered(false);
    for (const n of counts.values()) expect(n).toBe(2);

    // Backwards-compatible global subscribe still receives updates.
    let globalCalls = 0;
    const offGlobal = stage.subscribe(() => {
      globalCalls += 1;
    });
    stage.setOnScreen(["s5"]);
    expect(globalCalls).toBe(1);
    offGlobal();
    for (const off of unsubs) off();
  });
});

describe("ToastHost isolated ToastOverlay rendering", () => {
  test("ToastHost and sibling children render 0 extra times across 50 toast show/dismiss cycles", async () => {
    const noop = () => {};
    const sharedVal = (v: number) => ({
      value: v,
      get: () => v,
      set: (next: number) => {
        v = next;
      },
    });
    const Pass = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
    const toastMod = await loadIsolatedCjs("ui/Toast.tsx", {
      "@dougbot/ui/motion/micro": { toastNod: () => 0 },
      "expo-linear-gradient": { LinearGradient: () => null },
      "react-i18next": { useTranslation: () => ({ t: (k: string) => k }) },
      "react-native": {
        Pressable: Pass,
        View: Pass,
        StyleSheet: { create: (s: unknown) => s, absoluteFill: {} },
      },
      "react-native-gesture-handler": {
        Gesture: {
          Pan: () => {
            const chain = {
              activeOffsetY: () => chain,
              onStart: () => chain,
              onUpdate: () => chain,
              onEnd: () => chain,
            };
            return chain;
          },
        },
        GestureDetector: Pass,
      },
      "react-native-reanimated": {
        __esModule: true,
        default: { View: Pass },
        View: Pass,
        Easing: { bezier: () => noop, linear: noop },
        useAnimatedStyle: () => ({}),
        useSharedValue: sharedVal,
        withDelay: (_d: number, v: number) => v,
        withSpring: (v: number) => v,
        withTiming: (v: number) => v,
      },
      "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
      "react-native-worklets": { scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) },
      "@/agent/AgentAvatar": { AgentAvatar: () => null },
      "@/agent/looks": { lookOf: () => undefined },
      "./CodeWords": { CodeWords: ({ text }: { text: string }) => createElement("span", null, text) },
      "./Glass": { Glass: Pass },
      "./glass-look": { glassLook: () => ({ rim: {}, rimWidth: 1, solid: "#fff" }) },
      "./haptics": { haptics: { light: noop } },
      "./Icon": { Icon: () => null },
      "./IconButton": { IconButton: () => null },
      "./palette": {
        toastGlow: () => ({ colors: ["#000", "#000"], locations: [0, 1] }),
        toastToneOf: () => "success",
        toneColor: () => "#0f0",
        withAlpha: (c: string) => c,
      },
      "./rhythm": { CARD_PAD: 12, SCREEN_X: 16, TOOL_H: 32, TOUCH: 44 },
      "./simple-mode": { useSimpleMode: () => true },
      "./surfaces": { pillSurface: () => ({}), surfaceStyle: () => ({}) },
      "./Text": { Text: Pass },
      "./theme": {
        useTheme: () => ({
          colors: { green: "#0f0", greenInk: "#fff", glassSolid: "#fff", ink: "#000" },
          shadows: { e3: "" },
          reducedMotion: true,
          scheme: "light",
        }),
      },
      "./type-scale": { CHROME_MAX_SCALE: 1.2, weights: { semibold: "600" } },
    });

    const ToastHost = toastMod.ToastHost as React.FC<{ children?: ReactNode }>;
    const useToast = toastMod.useToast as () => (input: { title: string }) => void;

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    globalThis.setTimeout = ((fn: () => void) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    }) as typeof clearTimeout;

    try {
      let hostRenders = 0;
      let siblingRenders = 0;
      let showToast: ((input: { title: string }) => void) | null = null;

      // Calling ToastHost directly attaches ToastHost's hooks to this Fiber so any ToastHost re-render increments hostRenders.
      const TrackedHost: React.FC<{ children?: ReactNode }> = (props) => {
        hostRenders += 1;
        return ToastHost(props);
      };
      function AppSibling() {
        siblingRenders += 1;
        showToast = useToast();
        return createElement("span", { id: "app" }, "App");
      }

      const container = document.createElement("div");
      const root = createRoot(container);
      activeRoots.push(root);
      await act(async () => {
        root.render(createElement(TrackedHost, null, createElement(AppSibling)));
      });
      expect(hostRenders).toBe(1);
      expect(siblingRenders).toBe(1);

      for (let i = 0; i < 50; i++) {
        await act(async () => {
          showToast?.({ title: `Saved ${i}` });
        });
        expect(container.textContent).toContain(`Saved ${i}`);
        // Auto-hide timer schedules leaveTimer; second pass invokes onDone().
        await act(async () => {
          for (const [id, fn] of [...timers]) {
            timers.delete(id);
            fn();
          }
        });
        await act(async () => {
          for (const [id, fn] of [...timers]) {
            timers.delete(id);
            fn();
          }
        });
        expect(container.textContent).not.toContain(`Saved ${i}`);
      }

      // 0 extra ToastHost renders and 0 extra sibling renders across all 50 show + 50 dismiss transitions!
      expect(hostRenders).toBe(1);
      expect(siblingRenders).toBe(1);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

describe("HomeGlance and glance.ts invariants", () => {
  test("editorNow, portalAdjusting, and adjustmentsHref match reference implementations including tie-breaking", () => {
    const reviews = [
      {
        id: "r1",
        title: "Archived",
        status: "archived" as const,
        updatedAt: "2026-12-30T00:00:00Z",
        sender: { id: "e1", name: "Ana Silva" },
      },
      {
        id: "r2",
        title: "Mine",
        status: "in_review" as const,
        updatedAt: "2026-12-29T00:00:00Z",
        sender: { id: "me", name: "Eu" },
      },
      { id: "r3", title: "Agent", status: "in_review" as const, updatedAt: "2026-12-28T00:00:00Z", sender: null },
      {
        id: "r4",
        title: "Tie First",
        status: "changes" as const,
        updatedAt: "2026-12-20T12:00:00Z",
        sender: { id: "e2", name: "Diego Alves" },
      },
      {
        id: "r5",
        title: "Tie Second",
        status: "approved" as const,
        updatedAt: "2026-12-20T12:00:00Z",
        sender: { id: "e3", name: "Carla" },
      },
    ];
    expect(editorNow(reviews, "me")).toEqual({
      name: "Diego",
      reviewId: "r4",
      title: "Tie First",
      status: "changes",
    });
    expect(
      editorNow(
        [
          {
            id: "r6",
            title: "LeadingSpace",
            status: "approved",
            updatedAt: "2026-12-01T00:00:00Z",
            sender: { id: "e4", name: " Solo" },
          },
        ],
        "me",
      )?.name,
    ).toBe(" Solo");

    // Stable tie-breaking across > 3 equal counts, zero, undefined, and NaN.
    const clients = [
      { client: "zero", counts: { adjusting: 0 } },
      { client: "nan", counts: { adjusting: Number.NaN } },
      { client: "undef", counts: {} },
      { client: "a", counts: { adjusting: 2 } },
      { client: "b", counts: { adjusting: 2 } },
      { client: "c", counts: { adjusting: 5 } },
      { client: "d", counts: { adjusting: 2 } },
      { client: "e", counts: { adjusting: 2 } },
    ];
    const refPortal = () => {
      const asking = clients
        .map((c) => ({ client: c.client, n: c.counts.adjusting ?? 0 }))
        .filter((c) => c.n > 0)
        .sort((x, y) => y.n - x.n);
      return { total: asking.reduce((sum, c) => sum + c.n, 0), clients: asking.slice(0, 3).map((c) => c.client) };
    };
    expect(portalAdjusting(clients)).toEqual(refPortal());
    expect(portalAdjusting(clients)).toEqual({ total: 13, clients: ["c", "a", "b"] });

    // Early-exit adjustmentsHref handles 0, 1, many, and NaN identically.
    expect(adjustmentsHref([{ client: "nan", counts: { adjusting: Number.NaN } }])).toBe("/portal");
    expect(adjustmentsHref([{ client: "cafe aurora", counts: { adjusting: 1 } }])).toBe(
      "/portal/client/cafe%20aurora?tab=board",
    );
    expect(adjustmentsHref(clients)).toBe("/portal?alteracoes=1");
  });

  test("HomeGlance memoizes cards and GlanceCard skips re-renders on unrelated parent updates", async () => {
    const reviews = [
      {
        id: "r1",
        title: "Cut 1",
        status: "in_review" as const,
        updatedAt: "2026-12-20T12:00:00Z",
        sender: { id: "e1", name: "Diego Alves" },
      },
    ];
    const clients = [{ client: "acme", counts: { adjusting: 3 } }];
    let cardPressableRenders = 0;
    const Pass = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
    const CountedPressable = ({ children }: { children?: ReactNode }) => {
      cardPressableRenders += 1;
      return createElement("button", { type: "button" }, children);
    };

    const glanceMod = await loadIsolatedCjs("features/chats/HomeGlance.tsx", {
      "@dougbot/client": {
        useVideoReviews: () => ({ data: reviews }),
        usePortalOverview: () => ({ data: { clients } }),
      },
      "@dougbot/client/lib/portal": { portalClientName: (s: string) => s },
      "react-i18next": { useTranslation: () => ({ i18n: { language: "pt-BR" } }) },
      "react-native": {
        Pressable: CountedPressable,
        View: Pass,
        StyleSheet: { create: (s: unknown) => s },
      },
      "@/ui": { Icon: () => null, Text: Pass, useTheme: () => ({ scheme: "light" }) },
      "@/ui/navigation": { router: { push: () => {}, navigate: () => {} } },
      "@/ui/simple-mode": { useSimpleMode: () => false },
      "@/ui/surfaces": { CARD_RADIUS: 12, panelSurface: () => ({}), surfaceStyle: () => ({}) },
      "../portal/hooks": { usePortalOn: () => true },
      "../shared/hooks": {
        useColors: () => ({ muted: "#888", amberInk: "#a60" }),
        useMeId: () => "me",
        useOrgId: () => "org1",
      },
      "./glance": { editorNow, portalAdjusting, adjustmentsHref },
    });

    const HomeGlance = glanceMod.HomeGlance as React.FC;
    const root = mountRoot();
    let bump: ((n: number) => void) | null = null;
    function Parent() {
      const [tick, setTick] = useState(0);
      bump = setTick;
      return createElement("div", { "data-tick": tick }, createElement(HomeGlance));
    }

    await act(async () => {
      root.render(createElement(Parent));
    });
    expect(cardPressableRenders).toBe(2);

    for (let i = 1; i <= 50; i++) {
      await act(async () => {
        bump?.(i);
      });
    }
    // Memoized cards + React.memo(GlanceCard): 0 redundant GlanceCard renders across 50 parent updates!
    expect(cardPressableRenders).toBe(2);
  });
});

describe("useClientLogo pre-read size guard", () => {
  test("never calls File.prototype.base64 on 15 MB oversized files (asset.size or file.size) while keeping send fallback", async () => {
    let base64Calls = 0;
    let mutateCalls = 0;
    let lastMutation: unknown = null;
    const toasts: unknown[] = [];
    let currentFileSize = 15 * 1024 * 1024;
    let currentBase64 = "iVBORw0KGgoAAAANSUhEUg==";
    let pickedAsset: { uri: string; name: string; mimeType?: string; size?: number } = {
      uri: "file:///tmp/huge.png",
      name: "huge.png",
      mimeType: "image/png",
      size: 15 * 1024 * 1024,
    };

    class FakeFile {
      uri: string;
      size: number;
      constructor(uri: string) {
        this.uri = uri;
        this.size = currentFileSize;
      }
      async base64() {
        base64Calls += 1;
        return currentBase64;
      }
    }

    const logoMod = await loadIsolatedCjs("features/portal/useClientLogo.ts", {
      "@dougbot/client": {
        ApiError: class ApiError extends Error {},
        useSetPortalClientLogo: () => ({
          mutateAsync: async (payload: unknown) => {
            mutateCalls += 1;
            lastMutation = payload;
          },
          mutate: () => {},
          isPending: false,
        }),
      },
      "expo-document-picker": {
        getDocumentAsync: async () => ({ canceled: false, assets: [pickedAsset] }),
      },
      "expo-file-system": { File: FakeFile },
      "expo-image-picker": { launchImageLibraryAsync: async () => ({ canceled: true, assets: null }) },
      "@/ui": { useToast: () => (msg: unknown) => toasts.push(msg) },
      "../me/logic": { PHOTO_MAX_BASE64, photoContentType },
      "../shared/hooks": { useOrgId: () => "org1" },
      "../shared/parts": { errorHaptic: () => {}, successHaptic: () => {} },
      "./hooks": {
        usePortalFailed: () => () => {},
        usePortalWords: () => ({
          clientEdit: {
            notOnServer: "notOnServer",
            pictureTooBig: "pictureTooBig",
            pictureSaved: "pictureSaved",
            pictureRemoved: "pictureRemoved",
          },
        }),
      },
    });

    const PHOTO_MAX_BYTES = logoMod.PHOTO_MAX_BYTES as number;
    expect(PHOTO_MAX_BYTES).toBe(Math.floor((PHOTO_MAX_BASE64 * 3) / 4));
    const useClientLogo = logoMod.useClientLogo as (client: string) => { fromFiles: () => Promise<void> };

    let hookApi: { fromFiles: () => Promise<void> } | null = null;
    function Probe() {
      hookApi = useClientLogo("acme");
      return null;
    }
    const root = mountRoot();
    await act(async () => {
      root.render(createElement(Probe));
    });

    const runFromFiles = async () => {
      if (!hookApi) throw new Error("hookApi not mounted");
      await hookApi.fromFiles();
    };

    // 1. 15 MB via asset.size: base64 called 0 times.
    await runFromFiles();
    expect(base64Calls).toBe(0);
    expect(mutateCalls).toBe(0);
    expect(toasts).toEqual([{ title: "pictureTooBig", icon: "x" }]);

    // 2. 15 MB via file.size fallback (asset.size undefined): base64 called 0 times.
    toasts.length = 0;
    pickedAsset = { uri: "file:///tmp/huge2.png", name: "huge2.png", mimeType: "image/png" };
    currentFileSize = 15 * 1024 * 1024;
    await runFromFiles();
    expect(base64Calls).toBe(0);
    expect(mutateCalls).toBe(0);
    expect(toasts).toEqual([{ title: "pictureTooBig", icon: "x" }]);

    // 3. Exact boundary PHOTO_MAX_BYTES + 1 rejected pre-read; PHOTO_MAX_BYTES allowed.
    toasts.length = 0;
    pickedAsset = { uri: "file:///tmp/over1.png", name: "over1.png", size: PHOTO_MAX_BYTES + 1 };
    await runFromFiles();
    expect(base64Calls).toBe(0);
    expect(toasts).toEqual([{ title: "pictureTooBig", icon: "x" }]);

    // 4. Authoritative base64.length fallback still rejects when reported size is 0/unknown.
    toasts.length = 0;
    pickedAsset = { uri: "file:///tmp/unknown.png", name: "unknown.png", size: 0 };
    currentFileSize = 0;
    currentBase64 = "A".repeat(PHOTO_MAX_BASE64 + 4);
    await runFromFiles();
    expect(base64Calls).toBe(1);
    expect(mutateCalls).toBe(0);
    expect(toasts).toEqual([{ title: "pictureTooBig", icon: "x" }]);

    // 5. Valid small PNG uploads cleanly.
    toasts.length = 0;
    base64Calls = 0;
    pickedAsset = { uri: "file:///tmp/ok.png", name: "ok.png", mimeType: "image/png", size: 1024 };
    currentFileSize = 1024;
    currentBase64 = "iVBORw0KGgoAAAANSUhEUg==";
    await runFromFiles();
    expect(base64Calls).toBe(1);
    expect(mutateCalls).toBe(1);
    expect(lastMutation).toEqual({ imageBase64: currentBase64, contentType: "image/png" });
    expect(toasts).toEqual([{ title: "pictureSaved", icon: "check" }]);
  });
});

describe("useFilePictures referential stability", () => {
  test("returns strictly identical ImageSource objects per assetId across renders and resets on file change", async () => {
    let urlCalls = 0;
    const fakeApi = {
      live: {
        assetUrl: (orgId: string, fileId: string, assetId: string) => {
          urlCalls += 1;
          return `https://example.test/orgs/${orgId}/live/${fileId}/assets/${assetId}`;
        },
      },
    };
    const picMod = await loadIsolatedCjs("features/live-files/slides/pictures.ts", {
      "@dougbot/client": { useApi: () => fakeApi },
      "@/lib/auth": { appHeaders: () => ({ Cookie: "sid=1" }), lastCookie: () => "sid=1" },
    });

    const useFilePictures = picMod.useFilePictures as (
      orgId: string,
      fileId: string,
    ) => (assetId: string) => { uri: string; headers: Record<string, string>; cacheKey: string };

    let pic: ReturnType<typeof useFilePictures> | null = null;
    function Probe({ orgId, fileId, tick }: { orgId: string; fileId: string; tick: number }) {
      void tick;
      pic = useFilePictures(orgId, fileId);
      return null;
    }

    const root = mountRoot();
    await act(async () => {
      root.render(createElement(Probe, { orgId: "o1", fileId: "f1", tick: 0 }));
    });
    const readPic = (assetId: string) => {
      if (!pic) throw new Error("pic not mounted");
      return pic(assetId);
    };
    const firstA = readPic("a1");
    const firstB = readPic("b2");
    expect(firstA).toEqual({
      uri: "https://example.test/orgs/o1/live/f1/assets/a1",
      headers: { Cookie: "sid=1" },
      cacheKey: "live-asset:f1:a1",
    });
    expect(urlCalls).toBe(2);

    // Across repeated calls and parent re-renders, strict === identity holds and assetUrl is not called again.
    await act(async () => {
      root.render(createElement(Probe, { orgId: "o1", fileId: "f1", tick: 1 }));
    });
    expect(readPic("a1")).toBe(firstA);
    expect(readPic("b2")).toBe(firstB);
    expect(urlCalls).toBe(2);

    // Switching fileId invalidates cache cleanly.
    await act(async () => {
      root.render(createElement(Probe, { orgId: "o1", fileId: "f2", tick: 2 }));
    });
    const nextA = readPic("a1");
    expect(nextA).not.toBe(firstA);
    expect(nextA.cacheKey).toBe("live-asset:f2:a1");
    expect(urlCalls).toBe(3);
  });
});

describe("fileAgentId reverse scan parity", () => {
  test("matches [...arr].reverse().find parity on 2,000-entry spoke and participants without mutating inputs", () => {
    const spoke = Array.from({ length: 2_000 }, (_, i) =>
      i === 1_990
        ? { type: "agent", id: "earlier" }
        : i === 1_998
          ? { type: "agent", id: "atlas" }
          : i === 1_999
            ? { type: "agent", id: "blocked" }
            : { type: "person", id: `p${i}` },
    );
    const participants = [
      { type: "agent", id: "first-part" },
      { type: "person", id: "u1" },
      { type: "agent", id: "iris" },
      { type: "agent", id: "blocked" },
    ];
    const spokeCopy = [...spoke];
    const participantsCopy = [...participants];
    const askable = (id: string) => id !== "blocked";

    // Latest askable in spoke wins.
    expect(
      fileAgentId({
        createdBy: { type: "person", id: "u1" },
        spoke,
        participants,
        rightHandId: "rh",
        agentIds: ["fallback"],
        askable,
      }),
    ).toBe("atlas");

    // Fallback to latest askable in participants when spoke has none.
    expect(
      fileAgentId({
        createdBy: { type: "agent", id: "blocked" },
        spoke: [
          { type: "agent", id: "blocked" },
          { type: "person", id: "u1" },
        ],
        participants,
        rightHandId: "rh",
        agentIds: ["fallback"],
        askable,
      }),
    ).toBe("iris");

    // Fallback to rightHandId, then agentIds, then null.
    expect(
      fileAgentId({
        createdBy: { type: "person", id: "u1" },
        spoke: [],
        participants: [{ type: "agent", id: null }],
        rightHandId: "rh",
        agentIds: ["fallback"],
        askable,
      }),
    ).toBe("rh");
    expect(
      fileAgentId({
        createdBy: { type: "person", id: "u1" },
        spoke: [],
        participants: [],
        rightHandId: "blocked",
        agentIds: ["blocked", "fallback"],
        askable,
      }),
    ).toBe("fallback");
    expect(
      fileAgentId({
        createdBy: { type: "person", id: "u1" },
        spoke: [],
        participants: [],
        rightHandId: null,
        agentIds: ["blocked"],
        askable,
      }),
    ).toBeNull();

    // Input arrays were never mutated.
    expect(spoke).toEqual(spokeCopy);
    expect(participants).toEqual(participantsCopy);
  });
});
