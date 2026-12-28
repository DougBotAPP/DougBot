import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Avatar, encodeRecipe, PERSON_DEFAULT, PORTRAIT_MARK } from "@dougbot/ui";
import { setupDom } from "@dougbot/ui/testing/dom";
import { act, cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { mountWidgets } from "../src/pages/widgets/app.js";
import { isCriticalSelector, splitCriticalCss } from "../vite-split-css";

setupDom();

const WEB = join(import.meta.dir, "..");
const ROOT = join(WEB, "../..");

describe("split CSS critical trimming and cascade-safe deduplication", () => {
  test("excludes environment-only data attributes from critical CSS while keeping :not() web rules", () => {
    for (const sel of [
      "html[data-simple-mode] .shell",
      "html[data-desktop] .sidebar",
      "html[data-desktop=mac] .shell .sidebar",
      "html[data-desktop-renderer=cpu] *",
      ".sidebar[data-rail=true] .sidebar__scroll",
      "html:is([data-desktop=mac],[data-desktop=windows]):not([data-fullscreen]) .shell",
    ]) {
      expect(isCriticalSelector(sel)).toBe(false);
    }

    for (const sel of [
      "html:not([data-desktop]) .shell .sidebar",
      ".sidebar:not([data-rail=true]) .sidebar__scroll",
      ".lab-sessions__strip[data-panning],html[data-desktop] .lab-sessions__strip[data-panning]",
    ]) {
      expect(isCriticalSelector(sel)).toBe(true);
    }
  });

  test("omits non-conflicting critical declarations from deferred while preserving cascade ties and closure", () => {
    // 1. Disjoint tags and custom properties are never repeated in deferred.
    const disjoint = [
      ":root{--bg:#000;--unused:#111}",
      ".rare-widget{color:red}",
      "html{--only-html:#222}",
      ".ac-btn{display:flex;padding:8px}",
    ].join("");
    const dRes = splitCriticalCss(disjoint);
    expect(dRes.critical).toBe(":root{--bg:#000;--unused:#111}html{--only-html:#222}.ac-btn{display:flex;padding:8px}");
    expect(dRes.deferred).toBe(".rare-widget{color:red}");

    // 2. Equal-specificity property collision keeps ONLY the colliding property family, plus transitive closure.
    const transitive = [
      ".rare-card{border-color:red;margin:4px}",
      ".shell{border:1px solid #fff;padding:12px}",
      ".sidebar{border-width:2px;gap:8px}",
    ].join("");
    const tRes = splitCriticalCss(transitive);
    expect(tRes.critical).toBe(".shell{border:1px solid #fff;padding:12px}.sidebar{border-width:2px;gap:8px}");
    expect(tRes.deferred).toBe(
      ".rare-card{border-color:red;margin:4px}.shell{border:1px solid #fff}.sidebar{border-width:2px}",
    );

    // 3. Different layers (`@layer base` vs unlayered) never force duplication across layers.
    const crossLayer = ["@layer base;", "@layer base{.rare-base{color:red}}", ".shell{color:white}"].join("");
    const cRes = splitCriticalCss(crossLayer);
    expect(cRes.deferred).toBe("@layer base;@layer base{.rare-base{color:red}}");

    // 4. Disjoint media breakpoints (`max-width: 760px` vs `min-width: 761px`) never force duplication.
    const mediaDisjoint = [
      "@media (max-width:760px){.rare-card{padding:4px}}",
      "@media (min-width:761px){.shell{padding:12px}}",
    ].join("");
    const mRes = splitCriticalCss(mediaDisjoint);
    expect(mRes.deferred).toBe("@media (max-width:760px){.rare-card{padding:4px}}");
  });
});

describe("scroll compositing, opaque lab overlays, and compositor-only animations", () => {
  test("zero background-attachment: fixed across shared UI and Doug Central stylesheets", () => {
    for (const rel of [
      "packages/ui/src/styles/doug.css",
      "packages/ui/src/styles/vidro.css",
      "apps/web/src/pages/doug-central.css",
    ]) {
      const css = readFileSync(join(ROOT, rel), "utf8");
      expect(css).not.toMatch(/background-attachment\s*:\s*fixed/i);
      expect(css).toMatch(/background-attachment\s*:\s*scroll/i);
    }
  });

  test("lab mode disables backdrop-filter on opaque .ac-menu and .ac-toast surfaces", () => {
    const labCss = readFileSync(join(WEB, "src/lab.css"), "utf8");
    const resetBlock = labCss.slice(0, labCss.indexOf('html[data-shape="lab"] body'));
    expect(resetBlock).toContain(".ac-menu");
    expect(resetBlock).toContain(".ac-toast");
    expect(resetBlock).toContain("backdrop-filter: none;");
    expect(resetBlock).toContain("-webkit-backdrop-filter: none;");
  });

  test("heavy slide rail items and calendar agenda days use content-visibility: auto", () => {
    const slidesCss = readFileSync(join(WEB, "src/components/live/slides/slides.css"), "utf8");
    const railBlock = /\.sl-rail__item\s*\{[^}]*\}/.exec(slidesCss)?.[0] ?? "";
    expect(railBlock).toContain("content-visibility: auto;");
    expect(railBlock).toContain("contain-intrinsic-size: auto 108px;");

    const calCss = readFileSync(join(WEB, "src/pages/calendar.css"), "utf8");
    const dayBlock = /\.cal-agenda__day\s*\{[^}]*\}/.exec(calCss)?.[0] ?? "";
    expect(dayBlock).toContain("content-visibility: auto;");
    expect(dayBlock).toContain("contain-intrinsic-size: auto 84px;");
  });

  test("ac-appup-rim and item-landed keyframes animate only compositor-safe properties", () => {
    const componentsCss = readFileSync(join(ROOT, "packages/ui/src/styles/components.css"), "utf8");
    const rimBlock = /@keyframes\s+ac-appup-rim\s*\{[\s\S]*?\n\}/.exec(componentsCss)?.[0] ?? "";
    expect(rimBlock.length).toBeGreaterThan(0);
    expect(rimBlock).not.toContain("background-position");
    expect(rimBlock).toContain("opacity");

    const layoutCss = readFileSync(join(WEB, "src/layout.css"), "utf8");
    const landedBlock = /@keyframes\s+item-landed\s*\{[\s\S]*?\n\}/.exec(layoutCss)?.[0] ?? "";
    expect(landedBlock.length).toBeGreaterThan(0);
    expect(landedBlock).not.toContain("background-color");
    expect(landedBlock).not.toContain("box-shadow");
    expect(landedBlock).toContain("opacity");
  });
});

describe("hot-chunk static and dynamic engine leak guards", () => {
  test("ChatNotices imports ProviderLogo via dedicated subpath, never the @dougbot/ui root barrel", () => {
    const chatNotices = readFileSync(join(WEB, "src/components/ChatNotices.tsx"), "utf8");
    expect(chatNotices).not.toMatch(/import\(\s*["']@dougbot\/ui["']\s*\)/);
    expect(chatNotices).toContain('import("@dougbot/ui/provider-logo")');

    const uiPkg = JSON.parse(readFileSync(join(ROOT, "packages/ui/package.json"), "utf8")) as {
      exports: Record<string, unknown>;
    };
    expect(uiPkg.exports["./provider-logo"]).toBe("./src/components/ProviderLogo.tsx");
  });

  test("dougbot-time, Avatar, and artifact views avoid static engine and SpecBlock imports", () => {
    const dougbotTime = readFileSync(join(ROOT, "packages/ui/src/brand/dougbot-time.ts"), "utf8");
    expect(dougbotTime).not.toMatch(/from\s+["']\.\.\/agent\/engine/);
    expect(dougbotTime).toContain('from "../agent/gradients"');

    const avatar = readFileSync(join(ROOT, "packages/ui/src/components/Avatar.tsx"), "utf8");
    expect(avatar).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s+["']\.\.\/person\/(?:engine|PersonPortrait)/m);
    expect(avatar).toContain('import("../person/PersonPortrait")');

    const views = readFileSync(join(WEB, "src/components/artifacts/views.tsx"), "utf8");
    expect(views).not.toMatch(/^\s*import\s+\{\s*SpecBlock\s*\}\s+from/m);
    expect(views).toContain('import("@/components/blocks/SpecBlock")');
  });

  test("widgets app hoists and lazy-loads all 13 non-pt-BR locale modules", async () => {
    const appJs = readFileSync(join(WEB, "src/pages/widgets/app.js"), "utf8");
    expect(appJs).not.toContain("CONVERSAS DE EXEMPLO");
    expect(appJs).not.toContain("Object.assign(UI.en");

    const locales = ["en", "es", "fr", "de", "it", "nl", "ja", "ko", "zh-Hans", "id", "tr", "pl", "ru"] as const;
    for (const loc of locales) {
      const filePath = join(WEB, `src/pages/widgets/locales/${loc}.js`);
      expect(existsSync(filePath)).toBe(true);
      const mod = (await import(filePath)) as { default: Record<string, string> };
      expect(Object.keys(mod.default).length).toBeGreaterThanOrEqual(50);
    }
    const enMod = (await import(join(WEB, "src/pages/widgets/locales/en.js"))) as { default: Record<string, string> };
    expect(enMod.default["CONVERSAS DE EXEMPLO"]).toBe("EXAMPLE CHATS");
    expect(enMod.default["Criar widget"]).toBe("Create widget");
  });

  test("mountWidgets lazy-loads non-pt-BR locale modules and translates rendered UI", async () => {
    const origFetch = globalThis.fetch;
    const host = document.createElement("div");
    document.body.append(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<div class="widget-space"><div id="app"></div><div id="toast"></div></div>';
    globalThis.fetch = (async () => ({
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ templates: [], widgets: [] }),
      json: async () => ({ templates: [], widgets: [] }),
    })) as unknown as typeof fetch;
    const ctrl = mountWidgets(shadow, {
      orgId: "loc-org",
      userId: "loc-u",
      locale: "en-US",
      logo: "",
      onView: () => {},
    });
    try {
      const until = Date.now() + 2000;
      while (Date.now() < until && !shadow.querySelector("[data-chat-input]")) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(shadow.querySelector(".widget-space")?.getAttribute("data-locale")).toBe("en");
      expect(shadow.textContent).toContain("Create a home screen widget");
      expect(shadow.textContent).toContain("Use template");
    } finally {
      ctrl.dispose();
      host.remove();
      globalThis.fetch = origFetch;
    }
  });

  test("Avatar lazy-loads PersonPortrait for #px= recipe URLs without static engine coupling", async () => {
    const canvasProto = Object.getPrototypeOf(document.createElement("canvas")) as {
      getContext: (kind: string) => unknown;
    };
    const origGetContext = canvasProto.getContext;
    canvasProto.getContext = (kind: string) =>
      kind === "2d"
        ? {
            imageSmoothingEnabled: false,
            clearRect() {},
            fillRect() {},
            createLinearGradient: () => ({ addColorStop() {} }),
          }
        : null;
    try {
      const url = `/api/app/avatars/u1/pic.png${PORTRAIT_MARK}${encodeRecipe(PERSON_DEFAULT)}`;
      const view = render(createElement(Avatar, { name: "Ana Silva", imageUrl: url }));
      const until = Date.now() + 2000;
      while (Date.now() < until && !view.container.querySelector("canvas.ac-portrait")) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10));
        });
      }
      expect(view.container.querySelector("canvas.ac-portrait")).toBeTruthy();
    } finally {
      cleanup();
      canvasProto.getContext = origGetContext;
    }
  });
});
