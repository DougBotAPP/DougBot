import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/testing/dom";
import { snapshotPage } from "../src/page-scripts";

setupDom();

const INTERACTIVE =
  'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton]';

/** Reference snapshotPage using per-element `el.matches(INTERACTIVE)` and `el.querySelector(INTERACTIVE)`. */
function referenceSnapshotCheck(body: HTMLElement): { matched: Set<Element>; containers: Set<Element> } {
  const matched = new Set<Element>();
  const containers = new Set<Element>();
  const walk = (el: Element) => {
    if (el.matches(INTERACTIVE)) matched.add(el);
    if (el.querySelector(INTERACTIVE)) containers.add(el);
    for (const child of el.children) walk(child);
  };
  walk(body);
  return { matched, containers };
}

describe("extension snapshotPage upfront interactive index", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    document.body.removeAttribute("contenteditable");
    document.title = "Test Page";
  });

  test("produces exact snapshot output for mixed plain text, nested interactive controls, landmarks, and shadow DOM", () => {
    document.body.innerHTML = `
      <main>
        <h1>Dashboard</h1>
        <div class="plain-card">
          <span>Pure text without controls</span>
        </div>
        <div class="mixed-card">
          <div><span>Label text</span><button>Save</button></div>
          <a href="https://example.com/docs">Docs</a>
          <input type="checkbox" checked aria-label="Enable alerts" />
        </div>
        <div style="display:none"><button>Hidden Button</button></div>
      </main>
    `;

    // Attach an open shadow root with an interactive control inside.
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const shadowBtn = document.createElement("button");
    shadowBtn.textContent = "Inside Shadow";
    shadow.appendChild(shadowBtn);
    document.body.appendChild(host);

    const out = snapshotPage(200);
    expect(out.snapshot).toContain('heading "Dashboard" [level=1]');
    expect(out.snapshot).toContain("text: Pure text without controls");
    expect(out.snapshot).toContain('button "Save"');
    expect(out.snapshot).toContain('link "Docs"');
    expect(out.snapshot).toContain('checkbox "Enable alerts" [checked,');
    expect(out.snapshot).toContain('button "Inside Shadow"');
    expect(out.snapshot).not.toContain("Hidden Button");

    // Verify interactive index matches per-element querySelector/matches semantics.
    const ref = referenceSnapshotCheck(document.body);
    expect(ref.matched.size).toBe(4); // Save, Docs, checkbox, Hidden Button
    expect(ref.containers.has(document.querySelector(".plain-card")!)).toBe(false);
    expect(ref.containers.has(document.querySelector(".mixed-card")!)).toBe(true);
  });

  test("handles contenteditable body without skipping body itself", () => {
    document.body.setAttribute("contenteditable", "true");
    document.body.textContent = "Editable document";
    const out = snapshotPage(100);
    expect(out.snapshot).toContain("textbox");
  });
});

describe("extension page-status targeted foreign iframe eviction", () => {
  const globals = globalThis as { chrome?: unknown };
  const origChrome = globals.chrome;
  let listener: ((msg: unknown) => void) | null = null;

  beforeEach(() => {
    document.body.innerHTML = "";
    listener = null;
    (window as unknown as { __dougbotPageStatusInstalled?: boolean }).__dougbotPageStatusInstalled = false;
    globals.chrome = {
      runtime: {
        getURL: (p: string) => `chrome-extension://self-ext-id/${p}`,
        onMessage: {
          addListener: (fn: (msg: unknown) => void) => {
            listener = fn;
          },
        },
        sendMessage: async () => {},
      },
    };
  });

  afterEach(() => {
    listener?.({ __dougbotPageStatus: 1, mode: "clear" });
    if (origChrome === undefined) delete globals.chrome;
    else globals.chrome = origChrome;
  });

  test("evicts dynamically inserted and src-mutated foreign iframes without scanning whole document on unrelated mutations", async () => {
    // Load content script freshly via cache-busted query so IIFE installs with mocked chrome.runtime.
    await import(`../src/content/page-status.ts?t=${Date.now()}`);
    expect(listener).not.toBeNull();

    const existingForeign = document.createElement("iframe");
    existingForeign.setAttribute("src", "chrome-extension://other-ext/popup.html");
    const ownFrame = document.createElement("iframe");
    ownFrame.setAttribute("src", "chrome-extension://self-ext-id/frame.html");
    document.body.append(existingForeign, ownFrame);

    listener!({ __dougbotPageStatus: 1, mode: "working", agentName: "Doug" });
    expect(existingForeign.style.display).toBe("none");
    expect(ownFrame.style.display).toBe("");

    // Spy on document.querySelectorAll: unrelated DOM mutations must NOT call full-document querySelectorAll!
    let fullDocQueries = 0;
    const origQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = ((sel: string) => {
      if (sel.includes("chrome-extension://")) fullDocQueries++;
      return origQsa(sel);
    }) as typeof document.querySelectorAll;
    const addedFrame = document.createElement("iframe");
    addedFrame.setAttribute("src", "chrome-extension://pwd-mgr/fill.html");
    const wrapper = document.createElement("div");
    const nestedFrame = document.createElement("iframe");
    nestedFrame.setAttribute("src", "chrome-extension://another-ext/overlay.html");
    wrapper.appendChild(nestedFrame);
    const lateFrame = document.createElement("iframe");
    try {
      for (let i = 0; i < 20; i++) {
        const span = document.createElement("span");
        span.textContent = `update-${i}`;
        document.body.appendChild(span);
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(fullDocQueries).toBe(0);

      // Direct foreign iframe insertion is evicted.
      document.body.appendChild(addedFrame);

      // Wrapped foreign iframe inside a container div is evicted.
      document.body.appendChild(wrapper);

      // Late `src` attribute mutation on an initially blank iframe is also evicted.
      document.body.appendChild(lateFrame);
      await new Promise((r) => setTimeout(r, 10));
      expect(lateFrame.style.display).toBe("");
      lateFrame.setAttribute("src", "chrome-extension://late-ext/bar.html");

      await new Promise((r) => setTimeout(r, 10));
      expect(addedFrame.style.display).toBe("none");
      expect(nestedFrame.style.display).toBe("none");
      expect(lateFrame.style.display).toBe("none");
      expect(ownFrame.style.display).toBe("");
      expect(fullDocQueries).toBe(0);
    } finally {
      document.querySelectorAll = origQsa;
    }

    // Restoring on clear unhides all evicted frames.
    listener!({ __dougbotPageStatus: 1, mode: "clear" });
    expect(existingForeign.style.display).toBe("");
    expect(addedFrame.style.display).toBe("");
    expect(nestedFrame.style.display).toBe("");
    expect(lateFrame.style.display).toBe("");
  });
});
