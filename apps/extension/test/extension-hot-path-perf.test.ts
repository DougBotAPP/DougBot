import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/testing/dom";

const readExt = (rel: string) => Bun.file(new URL(`../${rel}`, import.meta.url).pathname).text();

describe("status-ui reconnect backoff, flashButtonLabel, and lazy openSidePanel", () => {
  const origChrome = (globalThis as Record<string, unknown>).chrome;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  afterEach(() => {
    (globalThis as Record<string, unknown>).chrome = origChrome;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  test("exponential backoff 300ms -> 10s cap, resets on message, stops on invalidated runtime or dispose", async () => {
    const scheduled: { ms: number; cb: () => void; cleared: boolean }[] = [];
    globalThis.setTimeout = ((cb: () => void, ms: number) => {
      const entry = { ms, cb, cleared: false };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => {
      const entry = handle as { cleared?: boolean } | undefined;
      if (entry) entry.cleared = true;
    }) as typeof clearTimeout;

    const portEvents: { onMessage: ((m: unknown) => void) | null; onDisconnect: (() => void) | null } = {
      onMessage: null,
      onDisconnect: null,
    };
    let runtimeId: string | undefined = "ext-test-id";
    let connects = 0;
    let tabsQueries = 0;
    const panelOpens: number[] = [];

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        get id() {
          return runtimeId;
        },
        lastError: undefined,
        connect: () => {
          connects++;
          return {
            onMessage: {
              addListener: (fn: (m: unknown) => void) => {
                portEvents.onMessage = fn;
              },
            },
            onDisconnect: {
              addListener: (fn: () => void) => {
                portEvents.onDisconnect = fn;
              },
            },
            postMessage: () => undefined,
            disconnect: () => undefined,
          };
        },
      },
      tabs: {
        getCurrent: async () => {
          tabsQueries++;
          return { id: 77 };
        },
      },
      sidePanel: {
        setOptions: async () => undefined,
        open: async ({ tabId }: { tabId: number }) => {
          panelOpens.push(tabId);
        },
      },
    };

    const statusUi = await import("../src/status-ui");
    // Importing status-ui must NOT eagerly query chrome.tabs.getCurrent().
    expect(tabsQueries).toBe(0);

    const relay = statusUi.createStatusRelay(() => undefined);
    expect(connects).toBe(1);

    // Repeated disconnects back off exponentially up to 10s.
    const expectedDelays = [300, 600, 1200, 2400, 4800, 9600, 10_000, 10_000];
    for (const expected of expectedDelays) {
      portEvents.onDisconnect?.();
      const last = scheduled.at(-1);
      expect(last?.ms).toBe(expected);
      last?.cb();
    }

    // Receiving a message resets backoff to 300ms.
    portEvents.onMessage?.({ type: "ping" });
    portEvents.onDisconnect?.();
    expect(scheduled.at(-1)?.ms).toBe(300);

    // Invalidated extension context stops further reconnect attempts.
    scheduled.at(-1)?.cb();
    runtimeId = undefined;
    const countBefore = scheduled.length;
    portEvents.onDisconnect?.();
    expect(scheduled.length).toBe(countBefore);

    relay.dispose();

    // flashButtonLabel clears previous timer on rapid clicks (WeakMap tracking).
    const fakeBtn = { textContent: "Copy" } as unknown as HTMLButtonElement;
    statusUi.flashButtonLabel(fakeBtn, "Copied", "Copy");
    const firstTimer = scheduled.at(-1);
    expect(fakeBtn.textContent).toBe("Copied");
    statusUi.flashButtonLabel(fakeBtn, "Copied again", "Copy");
    expect(firstTimer?.cleared).toBe(true);
    expect(fakeBtn.textContent).toBe("Copied again");
    scheduled.at(-1)?.cb();
    expect(fakeBtn.textContent).toBe("Copy");

    // openSidePanelFromCurrentWindow lazily calls chrome.tabs.getCurrent() once and caches tabId.
    expect(await statusUi.openSidePanelFromCurrentWindow()).toBe(true);
    expect(tabsQueries).toBe(1);
    expect(panelOpens).toEqual([77]);
    expect(await statusUi.openSidePanelFromCurrentWindow()).toBe(true);
    expect(tabsQueries).toBe(1);
    expect(panelOpens).toEqual([77, 77]);
  });
});

describe("framework-probe self-contained single-walk probe", () => {
  test("serialized probeFrameworkAtPoint.toString() runs standalone with React, Vue, Svelte, and Web Components", async () => {
    const { probeFrameworkAtPoint } = await import("../src/framework-probe");
    // Execute serialized function with zero module scope (just like chrome.scripting.executeScript world: MAIN).
    const standalone = new Function(`return (${probeFrameworkAtPoint.toString()});`)() as typeof probeFrameworkAtPoint;

    const origDocument = globalThis.document;
    try {
      // React Fiber chain with repeated identical _debugStack + >10 components to test dedupe & early break.
      const sharedStack = "Error\n  at react-dom.js:1:1\n  at http://localhost/src/App.tsx:42:7";
      let fiber: Record<string, unknown> | null = null;
      for (let i = 15; i >= 1; i--) {
        const Comp = Object.assign(() => null, { displayName: `Comp${i}` });
        fiber = { type: Comp, _debugStack: i > 12 ? "Error\n  at node_modules/x.js:1:1" : sharedStack, return: fiber };
      }
      const leaf: Record<string, unknown> = {
        localName: "button",
        parentElement: {
          localName: "div",
          parentElement: null,
          getAttribute: (name: string) => (name === "data-testid" ? "submit-btn" : null),
          __reactFiber$abc: fiber,
        },
        getAttribute: () => null,
      };
      (globalThis as Record<string, unknown>).document = { elementFromPoint: () => leaf };
      const reactRes = standalone(10, 20);
      expect(reactRes).toEqual({
        dataTestId: "submit-btn",
        framework: {
          kind: "react",
          component: "Comp1",
          ancestors: ["Comp2", "Comp3", "Comp4", "Comp5", "Comp6", "Comp7", "Comp8", "Comp9", "Comp10"],
          source: { file: "http://localhost/src/App.tsx", line: 42, col: 7 },
        },
      });

      // Svelte element
      const svelteEl = {
        localName: "span",
        parentElement: null,
        getAttribute: () => null,
        __svelte_meta: { loc: { file: "src/Card.svelte", line: 12, char: 4 } },
      };
      (globalThis as Record<string, unknown>).document = { elementFromPoint: () => svelteEl };
      expect(standalone(1, 1)).toEqual({
        framework: { kind: "svelte", component: "Card", source: { file: "src/Card.svelte", line: 12, col: 4 } },
      });

      // Custom element / Web Component
      const wcEl = { localName: "doug-panel", parentElement: null, getAttribute: () => null };
      (globalThis as Record<string, unknown>).document = { elementFromPoint: () => wcEl };
      expect(standalone(1, 1)).toEqual({
        framework: { kind: "web-component", component: "doug-panel" },
      });
    } finally {
      (globalThis as Record<string, unknown>).document = origDocument;
    }
  });
});

describe("icons template cache", () => {
  setupDom();

  test("returns distinct cloned SVGSVGElements with exact attributes", async () => {
    const { icon } = await import("../src/icons");
    const a = icon("sun");
    const b = icon("sun", 24);
    const c = icon("sun");
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(a.getAttribute("width")).toBe("16");
    expect(b.getAttribute("width")).toBe("24");
    expect(c.getAttribute("width")).toBe("16");
    expect(a.querySelectorAll("path").length).toBe(9);
    expect(b.querySelectorAll("path").length).toBe(9);

    const stop = icon("stop", 20);
    expect(stop.querySelector("rect")?.getAttribute("rx")).toBe("2");
    expect(stop.getAttribute("width")).toBe("20");
  });
});

describe("agent-window lazy restore, api coalescing, setup followTheme, and pages.css", () => {
  test("installAgentWindowListeners does not eagerly read storage on MV3 cold wake", async () => {
    const origChrome = (globalThis as Record<string, unknown>).chrome;
    let storageReads = 0;
    let windowsGets = 0;
    (globalThis as Record<string, unknown>).chrome = {
      windows: {
        onRemoved: { addListener: () => undefined },
        get: async () => {
          windowsGets++;
          return undefined;
        },
      },
      runtime: { onStartup: { addListener: () => undefined } },
      storage: {
        local: {
          get: async () => {
            storageReads++;
            return {};
          },
          remove: async () => undefined,
        },
      },
    };
    try {
      const { installAgentWindowListeners } = await import("../src/background/agent-window");
      installAgentWindowListeners();
      await Promise.resolve();
      expect(storageReads).toBe(0);
      expect(windowsGets).toBe(0);
    } finally {
      (globalThis as Record<string, unknown>).chrome = origChrome;
    }
  });

  test("api coalesces concurrent GETs and honors per-caller AbortSignal without cancelling other waiters", async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    let resolveFetch!: (res: Response) => void;
    let lastSignal: AbortSignal | undefined;

    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      fetchCalls++;
      lastSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve;
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      });
    }) as typeof fetch;

    try {
      const { createApi, ApiError } = await import("../src/api");
      const api = createApi("https://dougbot.test");

      // Two concurrent GETs to same path coalesce into 1 fetch; aborting one keeps the other alive.
      const c1 = new AbortController();
      const p1 = api.get<{ ok: boolean }>("/me", { signal: c1.signal });
      const p2 = api.get<{ ok: boolean }>("/me");
      expect(fetchCalls).toBe(1);

      c1.abort();
      await expect(p1).rejects.toBeInstanceOf(ApiError);
      expect(lastSignal?.aborted).toBe(false);

      resolveFetch(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      expect(await p2).toEqual({ ok: true });

      // Sole waiter aborting cancels underlying fetch.
      const c2 = new AbortController();
      const p3 = api.get<{ ok: boolean }>("/solo", { signal: c2.signal });
      expect(fetchCalls).toBe(2);
      c2.abort();
      await expect(p3).rejects.toBeInstanceOf(ApiError);
      expect(lastSignal?.aborted).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("followTheme returns unsubscribe handle removing media and storage listeners", async () => {
    const origChrome = (globalThis as Record<string, unknown>).chrome;
    const origWindow = globalThis.window;
    const origDoc = globalThis.document;
    let mediaListeners = 0;
    let storageListeners = 0;

    (globalThis as Record<string, unknown>).window = {
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {
          mediaListeners++;
        },
        removeEventListener: () => {
          mediaListeners--;
        },
      }),
    };
    (globalThis as Record<string, unknown>).document = {
      documentElement: { dataset: {} as Record<string, string> },
    };
    (globalThis as Record<string, unknown>).chrome = {
      storage: {
        local: { get: async () => ({}) },
        onChanged: {
          addListener: () => {
            storageListeners++;
          },
          removeListener: () => {
            storageListeners--;
          },
        },
      },
    };

    try {
      const { followTheme } = await import("../src/setup");
      const unsubscribe = followTheme();
      expect(mediaListeners).toBe(1);
      expect(storageListeners).toBe(1);
      unsubscribe();
      expect(mediaListeners).toBe(0);
      expect(storageListeners).toBe(0);
    } finally {
      (globalThis as Record<string, unknown>).chrome = origChrome;
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).document = origDoc;
    }
  });

  test("pages.css Manrope Variable @font-face declares Latin unicode-range", async () => {
    const css = await readExt("static/pages.css");
    const manropeBlock = css.slice(
      css.indexOf('"Manrope Variable"'),
      css.indexOf("*", css.indexOf('"Manrope Variable"')),
    );
    expect(manropeBlock).toContain("unicode-range:");
    expect(manropeBlock).toContain("U+0000-00FF");
  });
});
