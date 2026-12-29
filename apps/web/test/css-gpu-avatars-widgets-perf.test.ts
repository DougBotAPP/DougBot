import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { installLiquidGlass, LENS_SELECTOR } from "../../../packages/ui/src/brand/liquid-glass";
import { mountWidgets } from "../src/pages/widgets/app.js";

const ROOT = path.join(import.meta.dir, "../../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

function extractKeyframes(css: string, name: string): string {
  const re = new RegExp(`@keyframes\\s+${name}\\s*\\{((?:[^{}]|\\{[^{}]*\\})*)\\}`);
  const m = css.match(re);
  if (!m) throw new Error(`Missing @keyframes ${name}`);
  return m[1] ?? "";
}

function keyframeProps(body: string): string[] {
  return [...new Set([...body.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1] ?? ""))].sort();
}

describe("CSS cascade, composited keyframes, and content-visibility guards", () => {
  test("over-pages.css eliminates universal * > :has(.page-split) and :has(~ * .page-split) rules", () => {
    const css = read("apps/web/src/over-pages.css").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toContain(":has(~ * .page-split)");
    expect(css).not.toContain("* > :is(.page-split, :has(.page-split))");
    expect(css).not.toContain(".shell__main:not(.shell__main--chat) :has(.page-split)");
    expect(css).toContain(".page-split-host");
    for (const page of [
      "apps/web/src/pages/ApprovalsPage.tsx",
      "apps/web/src/pages/ProposalsPage.tsx",
      "apps/web/src/pages/IssuesPage.tsx",
    ]) {
      expect(read(page)).toContain("page-split-host");
    }
  });

  test("drive.css folder aurora uses composited transform only and pauses at rest", () => {
    const css = read("apps/web/src/pages/drive.css").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const name of ["drive-fold-drift-a", "drive-fold-drift-b", "drive-fold-drift-c"]) {
      const props = keyframeProps(extractKeyframes(css, name));
      expect(props).toEqual(["transform"]);
    }
    expect(css).toMatch(/\.drive-folder:not\(:hover,\s*:focus-within\)[^{]*\{\s*animation-play-state:\s*paused/);
  });

  test("infinite UI keyframes animate only composited properties (transform / opacity)", () => {
    const composited = new Set(["transform", "opacity"]);
    const checks: [string, string][] = [
      ["packages/ui/src/styles/doug.css", "dg-strip-run"],
      ["packages/ui/src/styles/components.css", "ac-tools-shimmer"],
      ["packages/ui/src/styles/components.css", "ac-plan-breathe"],
      ["packages/ui/src/styles/components.css", "ac-effortbar-shimmer"],
      ["packages/ui/src/styles/vidro.css", "vd-wait"],
      ["apps/web/src/pages/drive.css", "drive-track"],
      ["apps/web/src/components/browser/browser.css", "brw-step-lit"],
      ["apps/web/src/components/browser/browser.css", "brw-flip"],
      ["apps/web/src/components/browser/browser.css", "brw-mf-sheen"],
      ["apps/web/src/components/blocks/blocks.css", "live-block-shimmer"],
      ["apps/web/src/components/arrival/arrival.css", "team-walk"],
      ["apps/web/src/components/missions/missions.css", "mi-blink"],
    ];
    for (const [file, name] of checks) {
      const props = keyframeProps(extractKeyframes(read(file), name));
      expect(props.length).toBeGreaterThan(0);
      for (const prop of props) {
        expect(composited.has(prop)).toBe(true);
      }
    }
  });

  test("long lists opt into content-visibility: auto with hover/focus escape", () => {
    const targets: [string, string][] = [
      ["apps/web/src/components/threads/threads.css", ".threads-panel__card"],
      ["apps/web/src/pages/notifications.css", ".nt-item"],
      ["apps/web/src/pages/issues.css", ".issue-card"],
      ["apps/web/src/pages/portal.css", ".portal-card"],
    ];
    for (const [file, sel] of targets) {
      const css = read(file);
      expect(css).toContain("content-visibility: auto;");
      expect(css).toContain("contain-intrinsic-size: auto ");
      expect(css).toContain(`${sel}:is(:hover, :focus-within`);
      expect(css).toContain("content-visibility: visible;");
    }
  });
});

describe("avatar pipeline, liquid-glass cap, and bounded caches", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete document.documentElement.dataset.glassLens;
    delete document.documentElement.dataset.desktop;
    delete document.documentElement.dataset.shape;
  });

  test("liquid-glass caps <defs> <filter> nodes at <= 24 across 60 distinct resizes and skips scroll overlays", () => {
    expect(LENS_SELECTOR).not.toContain(".ac-composer");
    expect(LENS_SELECTOR).not.toContain(".channel__head-text");
    expect(LENS_SELECTOR).not.toContain(".sidebar__dock");

    const origCss = window.CSS;
    const origRO = window.ResizeObserver;
    const roHolder: { cb: ((entries: ResizeObserverEntry[]) => void) | null } = { cb: null };
    class FakeRO {
      constructor(cb: (entries: ResizeObserverEntry[]) => void) {
        roHolder.cb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(window, "CSS", {
      value: { supports: () => true },
      configurable: true,
    });
    Object.defineProperty(window, "ResizeObserver", {
      value: FakeRO,
      configurable: true,
    });
    try {
      const el = document.createElement("div");
      el.className = "dg-glass";
      document.body.append(el);
      const stop = installLiquidGlass(document);
      expect(roHolder.cb).not.toBeNull();
      for (let i = 0; i < 60; i++) {
        roHolder.cb?.([
          {
            target: el,
            borderBoxSize: [{ inlineSize: 80 + i * 8, blockSize: 40 + (i % 4) * 8 }],
            contentRect: { width: 80 + i * 8, height: 40 },
          } as unknown as ResizeObserverEntry,
        ]);
      }
      const filters = document.querySelectorAll("svg defs filter");
      expect(filters.length).toBeLessThanOrEqual(24);
      expect(filters.length).toBeGreaterThan(0);
      stop();
      expect(document.querySelectorAll("svg defs filter").length).toBe(0);
    } finally {
      Object.defineProperty(window, "CSS", { value: origCss, configurable: true });
      Object.defineProperty(window, "ResizeObserver", { value: origRO, configurable: true });
    }
  });

  test("BotFace, BotPortrait, dougbot-avatares, and UI height caches enforce performance invariants", () => {
    const botFace = read("packages/ui/src/components/BotFace.tsx");
    expect(botFace).toContain('const live = estado === "trabalhando";');
    expect(botFace).not.toContain("px >= 44");

    const botPortrait = read("packages/ui/src/components/BotPortrait.tsx");
    expect(botPortrait).toContain('canvas.toDataURL("image/png")');
    expect(botPortrait).not.toContain("sharedScratch.toBlob");

    const avatares = read("packages/ui/src/brand/dougbot-avatares.js");
    expect(avatares).toContain("scale >= 2.2");
    expect(avatares).toContain("MAX_GLASS_CACHE = 16");
    expect(avatares).toContain("willReadFrequently: true");
    expect(avatares).toContain("caminhos.size >= 512");

    expect(read("apps/web/src/components/RequestCard.tsx")).toContain("MAX_WAITING_HEIGHTS = 500");
    expect(read("apps/web/src/components/blocks/LiveBlock.tsx")).toContain("MAX_KEPT_BLOCKS = 500");
    expect(read("apps/web/src/components/blocks/McpAppCard.tsx")).toContain("MAX_MCP_APP_HEIGHTS = 500");
  });
});

describe("widgets app.js cacheState and localizeDom parity", () => {
  test("read-only renders trigger zero localStorage writes, legacy convs restore cleanly, and pagehide flushes dirty state", async () => {
    const origFetch = globalThis.fetch;
    const origScrollTo = (window as unknown as { scrollTo?: unknown }).scrollTo;
    (window as unknown as { scrollTo: () => void }).scrollTo = () => {};

    const orgId = "org-perf";
    const userId = "u-perf";
    const cacheKey = `douggy:${orgId}:${userId}:cache`;
    const legacyConvsKey = `douggy:${orgId}:${userId}:convs`;
    const activeKey = `douggy:${orgId}:${userId}:activeConv`;

    const legacyConvs = {
      novo: { id: "novo", title: "Nova conversa", msgs: [], widgetId: null, pending: null, building: null },
      "c-saved": {
        id: "c-saved",
        title: "Versão 2",
        msgs: [{ role: "user", text: "Passo 1 de 3" }],
        widgetId: null,
        pending: null,
        building: null,
      },
    };
    localStorage.clear();
    localStorage.setItem(legacyConvsKey, JSON.stringify(legacyConvs));
    localStorage.setItem(activeKey, JSON.stringify("c-saved"));

    let setCalls = 0;
    const origSet = localStorage.setItem.bind(localStorage);
    const spySet = (k: string, v: string) => {
      setCalls++;
      return origSet(k, v);
    };
    localStorage.setItem = spySet;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.endsWith("/templates") ? { templates: [] } : { widgets: [] };
      return { status: 200, ok: true, text: async () => JSON.stringify(body), json: async () => body } as Response;
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<div class="widget-space"><div id="app"></div><div id="toast" class="toast"></div></div>';
    location.hash = "#/chat?c=c-saved";

    const ctrl = mountWidgets(shadow, { orgId, userId, locale: "en", logo: "", onView: () => {} });
    try {
      for (let i = 0; i < 60 && !shadow.querySelector(".msgs"); i++) await Bun.sleep(10);
      // Boot restored legacy conversation and translated dynamic text cleanly.
      expect(shadow.textContent).toContain("Step 1 of 3");
      // Flush debounced boot write via pagehide.
      window.dispatchEvent(new Event("pagehide"));
      const cached = JSON.parse(localStorage.getItem(cacheKey) || "{}") as {
        active?: string;
        convs?: Record<string, unknown>;
      };
      expect(cached.active).toBe("c-saved");
      expect(cached.convs).toHaveProperty("c-saved");
      // Legacy duplicate `convs` key was removed once consolidated into `cache`.
      expect(localStorage.getItem(legacyConvsKey)).toBeNull();

      // 20 read-only re-renders on the same route must trigger ZERO localStorage writes.
      setCalls = 0;
      for (let i = 0; i < 20; i++) ctrl.go("#/chat?c=c-saved");
      await Bun.sleep(300);
      expect(setCalls).toBe(0);
    } finally {
      ctrl.dispose();
      host.remove();
      localStorage.setItem = origSet;
      globalThis.fetch = origFetch;
      (window as unknown as { scrollTo?: unknown }).scrollTo = origScrollTo;
      localStorage.clear();
    }
  });
});
