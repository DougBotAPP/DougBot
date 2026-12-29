import { createNetworkWatch, SETTLE_MAX_MS, settlePlan } from "./network-watch";
import {
  armSettle,
  chooseOption,
  disarmSettle,
  finalOf,
  pageLoaded,
  pointOf,
  type Snapshot,
  selectContents,
  setPickerValue,
  settlePage,
  snapshotPage,
  stateOf,
  viewport,
} from "./page-scripts";
import { webUrl } from "./protocol";
import { armSound, disarmSound, type Sound, type SoundTake, soundOf, takeSound } from "./sound-scripts";

/*
 * An agent's actions in a tab of the person's Chrome (docs/adr/doug-0079-person-browser.md), through Chrome's
 * debugger: real mouse and keyboard input (`Input.*`), the page read in an isolated world of its own (`page-scripts.ts`),
 * a screenshot for the judge's eyes. One action, its settling and the look after it are one call, as the agent's own
 * browser does them (`packages/engine/src/browser/surface.ts`).
 */

export type Target = { ref: string } | { x: number; y: number };

/** The screen layer's actions this tab does (`ScreenAction` in the engine); anything else is refused by name. */
export type TabAction =
  | { kind: "open"; url: string }
  | { kind: "back" }
  | { kind: "click" | "double_click" | "right_click" | "hover" | "check" | "uncheck"; at: Target }
  | { kind: "fill"; at: Target; text: string }
  | { kind: "type"; text: string; at?: Target }
  | { kind: "select"; at: Target; value: string }
  | { kind: "press"; key: string }
  | { kind: "scroll"; direction: "up" | "down" | "left" | "right"; pixels: number }
  | { kind: "pause"; ms: number };

import { createDevtoolsLog, DATA_TYPES, type DevtoolsRead } from "./devtools-log";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_LINES = 2500;

const send = <T = Record<string, unknown>>(tabId: number, method: string, params?: Record<string, unknown>) =>
  chrome.debugger.sendCommand<T>({ tabId }, method, params);

/** The tab's own requests, from the debugger's `Network.*` events (enabled lazily per tab). */
const network = createNetworkWatch();
/** What the tab's DevTools would show: console errors and the requests (`devtools`, for an agent testing it). */
const devlog = createDevtoolsLog();
const pageEnabled = new Set<number>();
const networkMode = new Map<number, "headers" | "buffered">();
const consoleEnabled = new Set<number>();
const navState = new Map<number, { seq: number; loading: boolean }>();
const viewportCache = new Map<number, { width: number; height: number; at: number }>();
const VIEWPORT_CACHE_MS = 10_000;
const hookedEvents = new WeakSet<object>();

function noteNavigation(tabId: number, loading?: boolean) {
  const cur = navState.get(tabId) ?? { seq: 0, loading: false };
  cur.seq += 1;
  if (loading !== undefined) cur.loading = loading;
  navState.set(tabId, cur);
}

function ensureEventListener() {
  const onEvent = chrome.debugger?.onEvent;
  if (!onEvent || hookedEvents.has(onEvent)) return;
  hookedEvents.add(onEvent);
  onEvent.addListener((source, method, params) => {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const now = performance.now();
    if (method.startsWith("Network.")) {
      network.event(tabId, method, params, now);
      if (method === "Network.requestWillBeSent") {
        const p = (params ?? {}) as { type?: unknown; frameId?: unknown };
        const mainFrame = worlds.get(tabId)?.frameId;
        if (p.type === "Document" && (!mainFrame || !p.frameId || p.frameId === mainFrame)) {
          noteNavigation(tabId);
        }
      }
      devlog.event(tabId, method, params, now);
      return;
    }
    if (method === "Page.frameStartedLoading" || method === "Page.frameStartedNavigating") {
      const frameId = (params as { frameId?: unknown } | undefined)?.frameId;
      const mainFrame = worlds.get(tabId)?.frameId;
      if (!mainFrame || typeof frameId !== "string" || frameId === mainFrame) {
        noteNavigation(tabId, true);
      }
      return;
    }
    if (method === "Page.frameNavigated") {
      const frame = (params as { frame?: { id?: string; parentId?: string } } | undefined)?.frame;
      if (!frame?.parentId) {
        worlds.delete(tabId);
        viewportCache.delete(tabId);
        noteNavigation(tabId);
      }
      return;
    }
    if (method === "Page.frameStoppedLoading" || method === "Page.loadEventFired") {
      const frameId = (params as { frameId?: unknown } | undefined)?.frameId;
      const mainFrame = worlds.get(tabId)?.frameId;
      if (!mainFrame || typeof frameId !== "string" || frameId === mainFrame) {
        const cur = navState.get(tabId);
        if (cur) cur.loading = false;
      }
      return;
    }
    if (method === "Runtime.executionContextDestroyed") {
      const contextId = (params as { executionContextId?: unknown } | undefined)?.executionContextId;
      if (typeof contextId === "number" && worlds.get(tabId)?.context === contextId) {
        worlds.delete(tabId);
      }
      return;
    }
    devlog.event(tabId, method, params, now);
  });
}

/** Enables lightweight `Page` lifecycle events once per tab for navigation tracking and world invalidation. */
async function ensurePageEvents(tabId: number) {
  ensureEventListener();
  if (pageEnabled.has(tabId)) return;
  pageEnabled.add(tabId);
  await send(tabId, "Page.enable").catch(() => {
    pageEnabled.delete(tabId);
  });
}

/**
 * Lazily enables `Network.enable`:
 * - `buffered = false` (settle tracking): 0-byte response body buffer (avoids ~10 MB/tab memory overhead).
 * - `buffered = true` (`devtools` command): 10 MB response body buffer so `Network.getResponseBody` works.
 */
async function ensureNetworkWatch(tabId: number, buffered: boolean) {
  ensureEventListener();
  const current = networkMode.get(tabId);
  if (current === "buffered" || (!buffered && current === "headers")) return;
  const target = buffered ? "buffered" : "headers";
  networkMode.set(tabId, target);
  if (buffered) devlog.watched(tabId, performance.now());
  const params = buffered
    ? { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 1_000_000 }
    : { maxTotalBufferSize: 0, maxResourceBufferSize: 0 };
  await send(tabId, "Network.enable", params).catch(() => {
    if (current) networkMode.set(tabId, current);
    else networkMode.delete(tabId);
  });
}

/** Lazily enables `Runtime.enable` and `Log.enable` only when `devtools` is invoked. */
async function ensureDevtoolsDomains(tabId: number) {
  ensureEventListener();
  devlog.watched(tabId, performance.now());
  const tasks: Promise<unknown>[] = [ensureNetworkWatch(tabId, true)];
  if (!consoleEnabled.has(tabId)) {
    consoleEnabled.add(tabId);
    tasks.push(
      send(tabId, "Runtime.enable").catch(() => undefined),
      send(tabId, "Log.enable").catch(() => undefined),
    );
  }
  await Promise.all(tasks);
}

/**
 * The tab's console and requests since it began to be watched, as DevTools shows them; with `bodies`, the answers of
 * the newest data requests (JSON and text only, cut and with secrets masked).
 */
export async function devtools(
  tabId: number,
  opts: { filter?: string; bodies?: boolean },
): Promise<DevtoolsRead & { watchedMs: number }> {
  await ensureDevtoolsDomains(tabId);
  const now = performance.now();
  const read = devlog.read(tabId, opts.filter);
  if (opts.bodies) {
    const wanted = read.requests
      .filter((r) => DATA_TYPES.has(r.type) && r.status !== null && r.body === undefined && !r.failed)
      .filter((r) => !r.mime || /json|text|xml|javascript/i.test(r.mime))
      .slice(-12);
    for (const r of wanted) {
      const out = await send<{ body: string; base64Encoded: boolean }>(tabId, "Network.getResponseBody", {
        requestId: r.id,
      }).catch(() => null);
      if (out && !out.base64Encoded) devlog.setBody(tabId, r.id, out.body);
    }
  }
  const fresh = devlog.read(tabId, opts.filter);
  const rel = (at: number) => Math.round(at - fresh.since);
  return {
    since: 0,
    watchedMs: Math.round(now - fresh.since),
    console: fresh.console.slice(-80).map((c) => ({ ...c, at: rel(c.at) })),
    requests: fresh.requests.slice(-120).map((r) => ({ ...r, at: rel(r.at) })),
  };
}

const HELPERS = {
  snapshotPage,
  pointOf,
  stateOf,
  selectContents,
  setPickerValue,
  chooseOption,
  armSettle,
  disarmSettle,
  settlePage,
  pageLoaded,
  viewport,
  finalOf,
  soundOf,
} as const;
type HelperName = keyof typeof HELPERS;
const HELPERS_VERSION = 1;
const HELPERS_SYMBOL = "doug.helpers";
let cachedHelperBundle: string | null = null;
function helperBundleSource(): string {
  cachedHelperBundle ??= `{${Object.entries(HELPERS)
    .map(([name, fn]) => `${JSON.stringify(name)}:${fn.toString()}`)
    .join(",")}}`;
  return cachedHelperBundle;
}

interface WorldEntry {
  key: string;
  frameId: string;
  context: number;
  installed: boolean;
}

/** The isolated world of each tab's current document. */
const worlds = new Map<number, WorldEntry>();

async function worldOf(tabId: number): Promise<WorldEntry> {
  await ensurePageEvents(tabId);
  const cached = worlds.get(tabId);
  if (cached && pageEnabled.has(tabId)) return cached;
  const { frameTree } = await send<{ frameTree: { frame: { id: string; loaderId: string } } }>(
    tabId,
    "Page.getFrameTree",
  );
  const frameId = frameTree.frame.id;
  const key = `${frameId}:${frameTree.frame.loaderId}`;
  const known = worlds.get(tabId);
  if (known?.key === key) return known;
  const { executionContextId } = await send<{ executionContextId: number }>(tabId, "Page.createIsolatedWorld", {
    frameId,
    worldName: "dougbot",
  });
  const entry: WorldEntry = { key, frameId, context: executionContextId, installed: false };
  worlds.set(tabId, entry);
  return entry;
}

/**
 * Runs one of the isolated-world helpers in the tab. Installs all helper functions once per isolated world /
 * navigation (guarded by a versioned global Symbol) so subsequent calls send only a tiny invocation expression.
 */
async function runHelper<K extends HelperName>(
  tabId: number,
  name: K,
  ...args: Parameters<(typeof HELPERS)[K]>
): Promise<Awaited<ReturnType<(typeof HELPERS)[K]>>> {
  return runHelperInternal(tabId, name, args, false) as Promise<Awaited<ReturnType<(typeof HELPERS)[K]>>>;
}

async function runHelperInternal(
  tabId: number,
  name: HelperName,
  args: unknown[],
  withViewport: boolean,
): Promise<unknown> {
  let last: unknown;
  const serializedArgs = JSON.stringify(args);
  const nameLit = JSON.stringify(name);
  for (let i = 0; i < 3; i++) {
    let world: WorldEntry | undefined;
    try {
      world = await worldOf(tabId);
      const callExpr = withViewport
        ? `Promise.resolve(h.f[${nameLit}](...${serializedArgs})).then((v)=>({v,w:innerWidth,h:innerHeight}))`
        : `h.f[${nameLit}](...${serializedArgs})`;
      const expression = world.installed
        ? `((g)=>{const h=g[Symbol.for(${JSON.stringify(HELPERS_SYMBOL)})];if(!h||h.v!==${HELPERS_VERSION})throw new Error("doug_helpers_missing");return ${callExpr}})(globalThis)`
        : `((g)=>{const K=Symbol.for(${JSON.stringify(HELPERS_SYMBOL)});let h=g[K];if(!h||h.v!==${HELPERS_VERSION}){h={v:${HELPERS_VERSION},f:${helperBundleSource()}};g[K]=h;}return ${callExpr}})(globalThis)`;
      const out = await send<{
        result: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(tabId, "Runtime.evaluate", {
        expression,
        contextId: world.context,
        returnByValue: true,
        awaitPromise: true,
      });
      if (out.exceptionDetails) {
        throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text ?? "the page refused");
      }
      world.installed = true;
      if (withViewport) {
        const packed = out.result.value as { v?: unknown; w?: unknown; h?: unknown } | undefined;
        if (packed && typeof packed.w === "number" && packed.w > 0 && typeof packed.h === "number" && packed.h > 0) {
          viewportCache.set(tabId, { width: packed.w, height: packed.h, at: performance.now() });
        }
        return packed?.v;
      }
      return out.result.value;
    } catch (error) {
      last = error;
      const text = error instanceof Error ? error.message : String(error);
      if (/doug_helpers_missing/.test(text) && world) {
        world.installed = false;
        continue;
      }
      if (!/context|destroyed|Cannot find|navigat/i.test(text)) throw error;
      noteNavigation(tabId);
      worlds.delete(tabId);
      viewportCache.delete(tabId);
      await sleep(250);
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

function resetDocument(tabId: number) {
  worlds.delete(tabId);
  viewportCache.delete(tabId);
  network.forget(tabId);
  devlog.forget(tabId);
}

export const forgetTab = (tabId: number) => {
  worlds.delete(tabId);
  viewportCache.delete(tabId);
  pageEnabled.delete(tabId);
  networkMode.delete(tabId);
  consoleEnabled.delete(tabId);
  navState.delete(tabId);
  network.forget(tabId);
  devlog.forget(tabId);
};

export async function look(tabId: number): Promise<Snapshot> {
  return (await runHelperInternal(tabId, "snapshotPage", [MAX_LINES], true)) as Snapshot;
}

/** Where the agent is about to point, told before the pointer moves: the panel draws its cursor there. */
type PointHook = (tabId: number, at: { x: number; y: number }, kind: TabAction["kind"]) => Promise<void> | void;
let pointHook: PointHook | null = null;
export function onPoint(hook: PointHook | null) {
  pointHook = hook;
}

/** The point of a target, after the cursor on the page has gone there. */
async function aim(tabId: number, at: Target, kind: TabAction["kind"]): Promise<{ x: number; y: number }> {
  const p = await pointFor(tabId, at);
  const res = pointHook?.(tabId, p, kind);
  if (res && typeof (res as Promise<void>).then === "function") await res.catch(() => undefined);
  return p;
}

async function pointFor(tabId: number, at: Target): Promise<{ x: number; y: number }> {
  if ("x" in at) return at;
  const p = await runHelper(tabId, "pointOf", at.ref.replace(/^@/, ""));
  if ("error" in p) throw new Error(p.error);
  if (p.covered) throw new Error(`${at.ref} is covered by ${p.covered}`);
  return p;
}

async function mouse(
  tabId: number,
  at: { x: number; y: number },
  button: "left" | "right" = "left",
  clicks = 1,
): Promise<void> {
  const base = { x: at.x, y: at.y, button, buttons: button === "left" ? 1 : 2 };
  await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y, button: "none" });
  for (let n = 1; n <= clicks; n++) {
    await send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mousePressed", clickCount: n });
    await send(tabId, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", clickCount: n });
  }
}

/** Key names as people write them, to what the debugger's key events take. */
const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};
const MODIFIERS: Record<string, number> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

export function keyOf(
  combo: string,
): { modifiers: number; key: string; code: string; keyCode: number; text?: string } | null {
  const parts = combo
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  const last = parts.pop();
  if (!last) return null;
  let modifiers = 0;
  for (const p of parts) {
    const m = MODIFIERS[p.toLowerCase()];
    if (m === undefined) return null;
    modifiers |= m;
  }
  const named = KEYS[last.toLowerCase()];
  if (named) return { modifiers, ...named };
  if (/^f([1-9]|1[0-2])$/i.test(last)) {
    const n = Number(last.slice(1));
    return { modifiers, key: `F${n}`, code: `F${n}`, keyCode: 111 + n };
  }
  if (last.length === 1) {
    const upper = last.toUpperCase();
    const letter = /[A-Z]/.test(upper);
    const digit = /[0-9]/.test(last);
    return {
      modifiers,
      key: modifiers & 8 ? upper : last,
      code: letter ? `Key${upper}` : digit ? `Digit${last}` : "",
      keyCode: upper.charCodeAt(0),
      // With Control, Alt or Meta a letter is a shortcut, not text.
      ...(modifiers & 7 ? {} : { text: modifiers & 8 ? upper : last }),
    };
  }
  return null;
}

async function press(tabId: number, combo: string) {
  const k = keyOf(combo);
  if (!k) throw new Error(`"${combo}" is not a key this browser knows (try Enter, Tab, Escape, Control+a)`);
  const { text, ...key } = k;
  await send(tabId, "Input.dispatchKeyEvent", {
    type: text ? "keyDown" : "rawKeyDown",
    ...key,
    windowsVirtualKeyCode: key.keyCode,
    ...(text ? { text, unmodifiedText: text } : {}),
  });
  await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...key, windowsVirtualKeyCode: key.keyCode });
}

async function readViewport(tabId: number): Promise<{ width: number; height: number; x: number; y: number }> {
  const metrics = await send<{
    cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
    visualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
    cssLayoutViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  }>(tabId, "Page.getLayoutMetrics").catch(() => null);
  const vp = metrics?.cssVisualViewport ?? metrics?.visualViewport ?? metrics?.cssLayoutViewport;
  if (
    vp &&
    typeof vp.clientWidth === "number" &&
    vp.clientWidth > 0 &&
    typeof vp.clientHeight === "number" &&
    vp.clientHeight > 0
  ) {
    const out = { width: vp.clientWidth, height: vp.clientHeight, x: vp.pageX ?? 0, y: vp.pageY ?? 0 };
    viewportCache.set(tabId, { width: out.width, height: out.height, at: performance.now() });
    return out;
  }
  const v = await runHelper(tabId, "viewport");
  viewportCache.set(tabId, { width: v.width, height: v.height, at: performance.now() });
  return v;
}

async function readViewportSize(tabId: number): Promise<{ width: number; height: number }> {
  const cached = viewportCache.get(tabId);
  if (cached && performance.now() - cached.at < VIEWPORT_CACHE_MS) {
    return { width: cached.width, height: cached.height };
  }
  const v = await readViewport(tabId);
  return { width: v.width, height: v.height };
}

async function act(tabId: number, action: TabAction, beforeDispatch?: () => Promise<void>): Promise<void> {
  switch (action.kind) {
    case "open": {
      const url = webUrl(action.url);
      if (!url) throw new Error("only http and https addresses open in the person's browser");
      resetDocument(tabId);
      noteNavigation(tabId, true);
      await send(tabId, "Page.navigate", { url });
      return;
    }
    case "back":
      resetDocument(tabId);
      noteNavigation(tabId, true);
      await send(tabId, "Runtime.evaluate", { expression: "history.back()" });
      return;
    case "pause":
      await sleep(Math.min(action.ms, 30_000));
      return;
    case "click": {
      const p = await aim(tabId, action.at, action.kind);
      await beforeDispatch?.();
      return mouse(tabId, p);
    }
    case "double_click": {
      const p = await aim(tabId, action.at, action.kind);
      await beforeDispatch?.();
      return mouse(tabId, p, "left", 2);
    }
    case "right_click":
      return mouse(tabId, await aim(tabId, action.at, action.kind), "right");
    case "hover": {
      const p = await aim(tabId, action.at, action.kind);
      await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, button: "none" });
      return;
    }
    case "check":
    case "uncheck": {
      if ("x" in action.at) throw new Error("a box is ticked by its element, not by a point on the page");
      const s = await runHelper(tabId, "stateOf", action.at.ref.replace(/^@/, ""));
      if ("error" in s) throw new Error(s.error);
      if (s.checked !== (action.kind === "check")) {
        const p = await aim(tabId, action.at, action.kind);
        await beforeDispatch?.();
        await mouse(tabId, p);
      }
      return;
    }
    case "select": {
      if ("x" in action.at) throw new Error("a list is picked by its element, not a point on the page");
      await beforeDispatch?.();
      const out = await runHelper(tabId, "chooseOption", action.at.ref.replace(/^@/, ""), action.value);
      if ("error" in out) throw new Error(out.error);
      return;
    }
    case "fill": {
      if (!("x" in action.at)) {
        const s = await runHelper(tabId, "stateOf", action.at.ref.replace(/^@/, ""));
        if ("error" in s) throw new Error(s.error);
        if (s.select) {
          const out = await runHelper(tabId, "chooseOption", action.at.ref.replace(/^@/, ""), action.text);
          if ("error" in out) throw new Error(out.error);
          return;
        }
        const picked = await runHelper(tabId, "setPickerValue", action.at.ref.replace(/^@/, ""), action.text);
        if ("error" in picked) throw new Error(picked.error);
        if ("set" in picked) return;
      }
      await mouse(tabId, await aim(tabId, action.at, action.kind));
      if (!("x" in action.at)) await runHelper(tabId, "selectContents", action.at.ref.replace(/^@/, ""));
      else await press(tabId, "Control+a");
      if (action.text) await send(tabId, "Input.insertText", { text: action.text });
      else await press(tabId, "Backspace");
      return;
    }
    case "type":
      if (action.at) await mouse(tabId, await aim(tabId, action.at, action.kind));
      await send(tabId, "Input.insertText", { text: action.text });
      return;
    case "press":
      await beforeDispatch?.();
      return press(tabId, action.key);
    case "scroll": {
      const v = await readViewportSize(tabId);
      const d = action.pixels;
      const [dx, dy] =
        action.direction === "down"
          ? [0, d]
          : action.direction === "up"
            ? [0, -d]
            : action.direction === "right"
              ? [d, 0]
              : [-d, 0];
      await send(tabId, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: Math.round(v.width / 2),
        y: Math.round(v.height / 2),
        deltaX: dx,
        deltaY: dy,
      });
      return;
    }
    default:
      throw new Error(`${(action as { kind: string }).kind.replace("_", " ")} isn't done in the person's browser`);
  }
}

/**
 * The settle after an action, at most `SETTLE_MAX_MS` in all: a short DOM quiet with no placeholder showing, then the
 * requests the action started (from a second before it), then the quiet again for their answers to be drawn.
 */
async function settle(tabId: number, lateMs: number, start: number) {
  const left = () => Math.max(0, start + SETTLE_MAX_MS - performance.now());
  await runHelper(tabId, "settlePage", lateMs, left()).catch(() => true);
  let waited = false;
  while (network.pending(tabId, start - 1000) > 0 && left() > 0) {
    waited = true;
    await sleep(40);
  }
  if (waited && left() > 0) await runHelper(tabId, "settlePage", 0, left()).catch(() => true);
}

/** One action; with `settle`, waits until the page stops changing and reads it again. */
export async function perform(tabId: number, action: TabAction, settleAfter: boolean): Promise<Snapshot | null> {
  const plan = settlePlan(action.kind);
  const isNavAction = action.kind === "open" || action.kind === "back";
  if (settleAfter) {
    await Promise.all([ensureNetworkWatch(tabId, false), ensurePageEvents(tabId)]);
  }
  const start = performance.now();
  const navBefore = navState.get(tabId)?.seq ?? 0;
  const shouldArm = settleAfter && plan.lateMs > 0 && !isNavAction;
  let armed = false;
  try {
    await act(tabId, action, async () => {
      if (!shouldArm) return;
      armed = await runHelper(tabId, "armSettle").catch(() => false);
    });
  } catch (error) {
    if (armed) void runHelper(tabId, "disarmSettle").catch(() => undefined);
    throw error;
  }
  if (!settleAfter) return null;
  await settle(tabId, plan.lateMs, start);
  // Only wait for document load + a second settle when a navigation actually started
  // (explicit open/back, main-frame load/navigation CDP event, or a Document request).
  const navNow = navState.get(tabId);
  const navigated =
    isNavAction ||
    Boolean(navNow && (navNow.loading || navNow.seq > navBefore)) ||
    (!pageEnabled.has(tabId) && plan.load);
  if (plan.load && navigated) {
    await runHelper(tabId, "pageLoaded", 8000).catch(() => true);
    const cur = navState.get(tabId);
    if (cur) cur.loading = false;
    await settle(tabId, 0, performance.now());
  }
  return look(tabId);
}

/** The most sound one call brings: its base64 fits the server's cap on an answer (about 15 minutes of a voice message). */
const SOUND_MAX_BYTES = 2_800_000;
/** How long the page gets to ask for its sound after the click. */
const SOUND_WAIT_MS = 8_000;

const pageFnSources = new WeakMap<(...args: never[]) => unknown, string>();

/** Runs one of `sound-scripts.ts`'s functions in the page's own world, where its player is. */
async function runInPage<A extends unknown[], T>(tabId: number, fn: (...args: A) => T, ...args: A) {
  let src = pageFnSources.get(fn as (...args: never[]) => unknown);
  if (!src) {
    src = fn.toString();
    pageFnSources.set(fn as (...args: never[]) => unknown, src);
  }
  const out = await send<{ result: { value?: unknown }; exceptionDetails?: { text?: string } }>(
    tabId,
    "Runtime.evaluate",
    {
      expression: `(${src})(...${JSON.stringify(args)})`,
      returnByValue: true,
      awaitPromise: true,
    },
  );
  if (out.exceptionDetails) throw new Error("the page didn't let its sound be read");
  return out.result.value as Awaited<T>;
}

/** Another site's sound, which the page may play and not read (a messenger's file server). Never with its cookies. */
async function fetchSound(url: string): Promise<Sound> {
  const res = await fetch(url, { credentials: "omit" });
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !/^(audio|video)\//i.test(type)) throw new Error("the page's sound couldn't be read from its address");
  if (Number(res.headers.get("content-length") ?? 0) > SOUND_MAX_BYTES) throw new Error("it is too long to hear here");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > SOUND_MAX_BYTES) throw new Error("it is too long to hear here");
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { data: btoa(text), type };
}

/**
 * The sound behind a control of the page (a voice message's play button) or an `<audio>`, without playing it: the page
 * is asked to play as a person would ask it, and what it was about to play is kept instead (`armSound`).
 */
export async function listen(tabId: number, ref: string): Promise<Sound> {
  const id = ref.replace(/^@/, "");
  const own = await runHelper(tabId, "soundOf", id);
  if ("error" in own) throw new Error(own.error);
  let take: SoundTake;
  if (own.url) take = await runInPage(tabId, takeSound, own.url, 0, SOUND_MAX_BYTES);
  else {
    const at = await aim(tabId, { ref: id }, "click");
    await runInPage(tabId, armSound);
    try {
      await mouse(tabId, at);
      take = await runInPage(tabId, takeSound, null, SOUND_WAIT_MS, SOUND_MAX_BYTES);
    } finally {
      await runInPage(tabId, disarmSound).catch(() => undefined);
    }
  }
  if (!take) {
    throw new Error(
      `${ref} started no sound: if it was a download button the sound may be ready now, so read the page again and use its new number`,
    );
  }
  if ("error" in take) throw new Error(take.error);
  return "url" in take ? fetchSound(take.url) : take;
}

/** The tab as a JPEG in CSS pixels, for the judge's eyes. */
export async function capture(tabId: number): Promise<{ data: string; width: number; height: number }> {
  const v = await readViewport(tabId);
  const { data } = await send<{ data: string }>(tabId, "Page.captureScreenshot", {
    format: "jpeg",
    quality: 60,
    clip: { x: v.x, y: v.y, width: v.width, height: v.height, scale: 1 },
  });
  return { data, width: v.width, height: v.height };
}

/**
 * The step that can't be undone in this action, or null: a click on a form's submit or on a control that says send,
 * pay, delete…, or Enter that sends a form. Its words, for the panel's question ("Aprovar envios").
 */
export async function finalStep(tabId: number, action: TabAction): Promise<string | null> {
  let out: { final: boolean; label: string };
  if (action.kind === "click" || action.kind === "double_click") {
    const target = "x" in action.at ? { x: action.at.x, y: action.at.y } : { ref: action.at.ref };
    out = await runHelper(tabId, "finalOf", target, null);
  } else if (action.kind === "press") {
    out = await runHelper(tabId, "finalOf", null, action.key);
  } else return null;
  return out.final ? out.label || "?" : null;
}
