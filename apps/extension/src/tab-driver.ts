import { createNetworkWatch, SETTLE_MAX_MS, settlePlan } from "./network-watch";
import {
  chooseOption,
  finalOf,
  pageLoaded,
  pointOf,
  prepareFill,
  type Snapshot,
  selectContents,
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

/** The tab's own requests, from the debugger's `Network.*` events (enabled once per tab). */
const network = createNetworkWatch();
/** What the tab's DevTools would show: console errors and the requests (`devtools`, for an agent testing it). */
const devlog = createDevtoolsLog();
/** The isolated world of each tab's current document. */
const worlds = new Map<number, { key: string; context: number }>();

/** Memoized function sources sent to `Runtime.evaluate`, avoiding repeated `Function.prototype.toString()`. */
const fnSources = new WeakMap<(...args: never[]) => unknown, string>();
function sourceOf(fn: (...args: never[]) => unknown): string {
  let src = fnSources.get(fn);
  if (src === undefined) {
    src = fn.toString();
    fnSources.set(fn, src);
  }
  return src;
}

const watching = new Set<number>();
let listening = false;
function ensureDebuggerListener() {
  if (listening || !chrome.debugger.onEvent) return;
  listening = true;
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (source.tabId === undefined) return;
    if (method === "Page.frameNavigated") {
      const frame = (params as { frame?: { parentId?: string } } | undefined)?.frame;
      if (!frame?.parentId) worlds.delete(source.tabId);
    } else if (method === "Runtime.executionContextDestroyed") {
      const destroyedId = (params as { executionContextId?: number } | undefined)?.executionContextId;
      const known = worlds.get(source.tabId);
      if (known && (destroyedId === undefined || known.context === destroyedId)) worlds.delete(source.tabId);
    } else if (method === "Runtime.executionContextsCleared") {
      worlds.delete(source.tabId);
    }
    const now = performance.now();
    network.event(source.tabId, method, params, now);
    devlog.event(source.tabId, method, params, now);
  });
}

async function watchNetwork(tabId: number) {
  ensureDebuggerListener();
  if (watching.has(tabId)) return;
  watching.add(tabId);
  devlog.watched(tabId, performance.now());
  // An older Chrome or a page the debugger can't watch: the settle goes on the DOM alone. Answers are kept a while
  // (up to 1 MB each, 10 MB in all) so an agent testing the page can read what the API sent.
  const [netRes] = await Promise.allSettled([
    send(tabId, "Network.enable", { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 1_000_000 }),
    send(tabId, "Runtime.enable"),
    send(tabId, "Log.enable"),
    send(tabId, "Page.enable"),
  ]);
  if (netRes.status === "rejected") watching.delete(tabId);
}

/**
 * The tab's console and requests since it began to be watched, as DevTools shows them; with `bodies`, the answers of
 * the newest data requests (JSON and text only, cut and with secrets masked).
 */
export async function devtools(
  tabId: number,
  opts: { filter?: string; bodies?: boolean },
): Promise<DevtoolsRead & { watchedMs: number }> {
  await watchNetwork(tabId);
  const now = performance.now();
  let read = devlog.read(tabId, opts.filter);
  if (opts.bodies) {
    const wanted = read.requests
      .filter((r) => DATA_TYPES.has(r.type) && r.status !== null && r.body === undefined && !r.failed)
      .filter((r) => !r.mime || /json|text|xml|javascript/i.test(r.mime))
      .slice(-12);
    if (wanted.length > 0) {
      const bodies = await Promise.all(
        wanted.map((r) =>
          send<{ body: string; base64Encoded: boolean }>(tabId, "Network.getResponseBody", {
            requestId: r.id,
          }).catch(() => null),
        ),
      );
      let updated = false;
      for (let i = 0; i < wanted.length; i++) {
        const out = bodies[i];
        const req = wanted[i];
        if (out && req && !out.base64Encoded) {
          devlog.setBody(tabId, req.id, out.body);
          updated = true;
        }
      }
      if (updated) read = devlog.read(tabId, opts.filter);
    }
  }
  const rel = (at: number) => Math.round(at - read.since);
  return {
    since: 0,
    watchedMs: Math.round(now - read.since),
    console: read.console.slice(-80).map((c) => ({ ...c, at: rel(c.at) })),
    requests: read.requests.slice(-120).map((r) => ({ ...r, at: rel(r.at) })),
  };
}

async function worldOf(tabId: number): Promise<number> {
  const cached = worlds.get(tabId);
  if (cached) return cached.context;
  ensureDebuggerListener();
  const { frameTree } = await send<{ frameTree: { frame: { id: string; loaderId: string } } }>(
    tabId,
    "Page.getFrameTree",
  );
  const key = `${frameTree.frame.id}:${frameTree.frame.loaderId}`;
  const known = worlds.get(tabId);
  if (known?.key === key) return known.context;
  const { executionContextId } = await send<{ executionContextId: number }>(tabId, "Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "dougbot",
  });
  worlds.set(tabId, { key, context: executionContextId });
  return executionContextId;
}

/** Runs one of `page-scripts.ts`'s functions in the tab; a document replaced meanwhile is tried again on the new one. */
async function run<A extends unknown[], T>(tabId: number, fn: (...args: A) => T, ...args: A): Promise<Awaited<T>> {
  let last: unknown;
  const src = sourceOf(fn as (...args: never[]) => unknown);
  const expression = `(${src})(...${JSON.stringify(args)})`;
  for (let i = 0; i < 3; i++) {
    try {
      const context = await worldOf(tabId);
      const out = await send<{
        result: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(tabId, "Runtime.evaluate", {
        expression,
        contextId: context,
        returnByValue: true,
        awaitPromise: true,
      });
      if (out.exceptionDetails) {
        throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text ?? "the page refused");
      }
      return out.result.value as Awaited<T>;
    } catch (error) {
      last = error;
      const text = error instanceof Error ? error.message : String(error);
      if (!/context|destroyed|Cannot find|navigat/i.test(text)) throw error;
      worlds.delete(tabId);
      await sleep(250);
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

export const forgetTab = (tabId: number) => {
  worlds.delete(tabId);
  watching.delete(tabId);
  network.forget(tabId);
  devlog.forget(tabId);
};

export async function look(tabId: number): Promise<Snapshot> {
  // From the first look on, the tab's console and requests are kept for `devtools`.
  await watchNetwork(tabId);
  return run(tabId, snapshotPage, MAX_LINES);
}

/** Where the agent is about to point, told before the pointer moves: the panel draws its cursor there. */
type PointHook = (tabId: number, at: { x: number; y: number }, kind: TabAction["kind"]) => Promise<void>;
let pointHook: PointHook | null = null;
export function onPoint(hook: PointHook | null) {
  pointHook = hook;
}

/** The point of a target, after the cursor on the page has gone there. */
async function aim(tabId: number, at: Target, kind: TabAction["kind"]): Promise<{ x: number; y: number }> {
  const p = await pointFor(tabId, at);
  await pointHook?.(tabId, p, kind).catch(() => undefined);
  return p;
}

async function pointFor(tabId: number, at: Target): Promise<{ x: number; y: number }> {
  if ("x" in at) return at;
  const p = await run(tabId, pointOf, at.ref.replace(/^@/, ""));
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

async function act(tabId: number, action: TabAction): Promise<void> {
  switch (action.kind) {
    case "open": {
      const url = webUrl(action.url);
      if (!url) throw new Error("only http and https addresses open in the person's browser");
      forgetTab(tabId);
      await send(tabId, "Page.navigate", { url });
      return;
    }
    case "back":
      forgetTab(tabId);
      await send(tabId, "Runtime.evaluate", { expression: "history.back()" });
      return;
    case "pause":
      await sleep(Math.min(action.ms, 30_000));
      return;
    case "click":
      return mouse(tabId, await aim(tabId, action.at, action.kind));
    case "double_click":
      return mouse(tabId, await aim(tabId, action.at, action.kind), "left", 2);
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
      const s = await run(tabId, stateOf, action.at.ref.replace(/^@/, ""));
      if ("error" in s) throw new Error(s.error);
      if (s.checked !== (action.kind === "check")) await mouse(tabId, await aim(tabId, action.at, action.kind));
      return;
    }
    case "select": {
      if ("x" in action.at) throw new Error("a list is picked by its element, not a point on the page");
      const out = await run(tabId, chooseOption, action.at.ref.replace(/^@/, ""), action.value);
      if ("error" in out) throw new Error(out.error);
      return;
    }
    case "fill": {
      if (!("x" in action.at)) {
        const ref = action.at.ref.replace(/^@/, "");
        const prepared = await run(tabId, prepareFill, ref, action.text);
        if ("error" in prepared) throw new Error(prepared.error);
        if ("done" in prepared) return;
        if (prepared.covered) throw new Error(`${action.at.ref} is covered by ${prepared.covered}`);
        await pointHook?.(tabId, prepared, action.kind).catch(() => undefined);
        await mouse(tabId, prepared);
        await run(tabId, selectContents, ref);
      } else {
        await mouse(tabId, await aim(tabId, action.at, action.kind));
        await press(tabId, "Control+a");
      }
      if (action.text) await send(tabId, "Input.insertText", { text: action.text });
      else await press(tabId, "Backspace");
      return;
    }
    case "type":
      if (action.at) await mouse(tabId, await aim(tabId, action.at, action.kind));
      await send(tabId, "Input.insertText", { text: action.text });
      return;
    case "press":
      return press(tabId, action.key);
    case "scroll": {
      const v = await run(tabId, viewport);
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
  await run(tabId, settlePage, lateMs, left()).catch(() => true);
  let waited = false;
  while (network.pending(tabId, start - 1000) > 0 && left() > 0) {
    waited = true;
    await sleep(40);
  }
  if (waited && left() > 0) await run(tabId, settlePage, 0, left()).catch(() => true);
}

/** One action; with `settle`, waits until the page stops changing and reads it again. */
export async function perform(tabId: number, action: TabAction, settleAfter: boolean): Promise<Snapshot | null> {
  if (settleAfter) await watchNetwork(tabId);
  const start = performance.now();
  await act(tabId, action);
  if (!settleAfter) return null;
  const plan = settlePlan(action.kind);
  await settle(tabId, plan.lateMs, start);
  // A fill, a hover or a scroll stays on the page: no load to wait for, nor a second settle.
  if (plan.load) {
    await run(tabId, pageLoaded, 8000).catch(() => true);
    await settle(tabId, 0, performance.now());
  }
  return look(tabId);
}

/** The most sound one call brings: its base64 fits the server's cap on an answer (about 15 minutes of a voice message). */
const SOUND_MAX_BYTES = 2_800_000;
/** How long the page gets to ask for its sound after the click. */
const SOUND_WAIT_MS = 8_000;

/** Runs one of `sound-scripts.ts`'s functions in the page's own world, where its player is. */
async function runInPage<A extends unknown[], T>(tabId: number, fn: (...args: A) => T, ...args: A) {
  const out = await send<{ result: { value?: unknown }; exceptionDetails?: { text?: string } }>(
    tabId,
    "Runtime.evaluate",
    {
      expression: `(${sourceOf(fn as (...args: never[]) => unknown)})(...${JSON.stringify(args)})`,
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
  const own = await run(tabId, soundOf, id);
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
  const v = await run(tabId, viewport);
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
    out = await run(tabId, finalOf, target, null);
  } else if (action.kind === "press") {
    out = await run(tabId, finalOf, null, action.key);
  } else return null;
  return out.final ? out.label || "?" : null;
}
