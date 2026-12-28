import { expect, test } from "bun:test";
import { callOf } from "../src/agents";
import { siteMessage, TAG } from "../src/protocol";
import { keyOf } from "../src/tab-driver";

/** The person's browser for agents (docs/adr/doug-0079-person-browser.md): what the panel takes and how keys go. */

test("keys as people write them become the debugger's key events", () => {
  expect(keyOf("Enter")).toMatchObject({ key: "Enter", keyCode: 13, text: "\r", modifiers: 0 });
  expect(keyOf("Control+a")).toMatchObject({ key: "a", code: "KeyA", modifiers: 2 });
  expect(keyOf("Control+a")?.text).toBeUndefined();
  expect(keyOf("shift+Tab")).toMatchObject({ key: "Tab", modifiers: 8 });
  expect(keyOf("F5")).toMatchObject({ key: "F5", keyCode: 116 });
  expect(keyOf("Hyper+x")).toBeNull();
  expect(keyOf("Gibberish")).toBeNull();
});

test("an agent's call from the site is taken only with a call id", () => {
  const id = "4b0d4c7e-4c3e-4f7a-9a3f-1b2c3d4e5f60";
  expect(siteMessage({ [TAG]: 1, type: "tab-call", id, call: { op: "look" } })).toEqual({
    type: "tab-call",
    id,
    call: { op: "look" },
  });
  expect(siteMessage({ [TAG]: 1, type: "tab-call", id: "nope", call: {} })).toBeNull();
  expect(siteMessage({ [TAG]: 1, type: "tab-link?" })).toEqual({ type: "tab-link?" });
  expect(siteMessage({ type: "tab-call", id, call: {} })).toBeNull();
});

test("a call to hear the page names one control by its number", () => {
  const agent = { id: "a1", name: "Doug" };
  expect(callOf({ agent, op: "listen", ref: "e36" })).toEqual({ agent, op: "listen", ref: "e36" });
  expect(callOf({ agent, op: "listen", ref: "document.cookie" })).toBeNull();
  expect(callOf({ agent, op: "listen" })).toBeNull();
});

test("tab-driver caches isolated world until navigation/context destruction, fetches bodies in parallel, and collapses fill", async () => {
  const savedChrome = (globalThis as { chrome?: unknown }).chrome;
  type DebuggerEventListener = (source: { tabId?: number }, method: string, params?: unknown) => void;
  const listeners: DebuggerEventListener[] = [];
  const emitEvent: DebuggerEventListener = (source, method, params) => {
    for (const fn of listeners) fn(source, method, params);
  };
  let frameTreeCalls = 0;
  let evalCalls = 0;
  let inFlightBodies = 0;
  let maxParallelBodies = 0;
  (globalThis as { chrome?: unknown }).chrome = {
    debugger: {
      onEvent: {
        addListener: (cb: DebuggerEventListener) => {
          listeners.push(cb);
        },
      },
      sendCommand: async (_target: { tabId: number }, method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") {
          frameTreeCalls += 1;
          return { frameTree: { frame: { id: "f1", loaderId: `l${frameTreeCalls}` } } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 100 + frameTreeCalls };
        if (method === "Network.getResponseBody") {
          inFlightBodies += 1;
          if (inFlightBodies > maxParallelBodies) maxParallelBodies = inFlightBodies;
          await new Promise((r) => setTimeout(r, 15));
          inFlightBodies -= 1;
          return { body: '{"ok":true}', base64Encoded: false };
        }
        if (method === "Page.captureScreenshot") return { data: "jpg" };
        if (method === "Runtime.evaluate") {
          evalCalls += 1;
          const expr = String(params?.expression ?? "");
          if (expr.includes("snapshotPage"))
            return { result: { value: { snapshot: "- textbox [ref=e1]", url: "https://a.test", title: "A" } } };
          if (expr.includes("prepareFill")) return { result: { value: { x: 12, y: 24, covered: null } } };
          if (expr.includes("selectContents")) return { result: { value: true } };
          if (expr.includes("viewport")) return { result: { value: { width: 800, height: 600, x: 0, y: 0 } } };
          return { result: { value: true } };
        }
        return {};
      },
    },
  };
  const { capture, devtools, forgetTab, look, perform } = await import("../src/tab-driver");
  const tabId = 777;
  try {
    await look(tabId);
    expect(frameTreeCalls).toBe(1);
    const beforeFillEvals = evalCalls;
    await perform(tabId, { kind: "fill", at: { ref: "e1" }, text: "hello" }, false);
    // Only prepareFill + selectContents (2 evals instead of 4), and 0 extra Page.getFrameTree calls.
    expect(evalCalls - beforeFillEvals).toBe(2);
    expect(frameTreeCalls).toBe(1);

    // Subframe navigation keeps the main-frame world cached; main-frame navigation invalidates it.
    emitEvent({ tabId }, "Page.frameNavigated", { frame: { id: "sub", parentId: "f1" } });
    await capture(tabId);
    expect(frameTreeCalls).toBe(1);
    emitEvent({ tabId }, "Page.frameNavigated", { frame: { id: "f1" } });
    await capture(tabId);
    expect(frameTreeCalls).toBe(2);

    // Runtime.executionContextDestroyed invalidates the cached world too.
    emitEvent({ tabId }, "Runtime.executionContextDestroyed", { executionContextId: 102 });
    await capture(tabId);
    expect(frameTreeCalls).toBe(3);

    // devtools({ bodies: true }) fetches response bodies concurrently.
    for (let i = 0; i < 6; i++) {
      emitEvent({ tabId }, "Network.requestWillBeSent", {
        requestId: `req-${i}`,
        type: "Fetch",
        request: { url: `https://api.test/${i}`, method: "GET" },
      });
      emitEvent({ tabId }, "Network.responseReceived", {
        requestId: `req-${i}`,
        type: "Fetch",
        response: { status: 200, mimeType: "application/json" },
      });
      emitEvent({ tabId }, "Network.loadingFinished", { requestId: `req-${i}` });
    }
    const read = await devtools(tabId, { bodies: true });
    expect(maxParallelBodies).toBeGreaterThanOrEqual(4);
    expect(read.requests.filter((r) => r.body).length).toBe(6);
  } finally {
    forgetTab(tabId);
    (globalThis as { chrome?: unknown }).chrome = savedChrome;
  }
});
