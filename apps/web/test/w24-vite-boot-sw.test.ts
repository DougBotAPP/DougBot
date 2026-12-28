import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DM_CHANNELS_MAX, DM_CHANNELS_STORAGE_KEY, seedBoot, type WorkspaceBoot } from "@dougbot/client/boot";
import { setupDom } from "@dougbot/ui/testing/dom";
import { QueryClient } from "@tanstack/react-query";
import { rememberDmChannels } from "../src/routes/org.$orgId";
import config from "../vite.config";
import { firstScreenChunks, importLoop } from "../vite-first-screen";
import { preloadRoutes, ROUTE_FILES } from "../vite-route-preload";
import { removeBootSvgGaussianFilters, splitCriticalCss } from "../vite-split-css";

setupDom();

const WEB_DIR = join(import.meta.dir, "..");
const SRC_DIR = join(WEB_DIR, "src");
const INDEX_HTML = readFileSync(join(WEB_DIR, "index.html"), "utf8");
const SW_SOURCE = readFileSync(join(WEB_DIR, "public/sw.js"), "utf8");

afterEach(() => {
  try {
    localStorage.removeItem(DM_CHANNELS_STORAGE_KEY);
  } catch {}
});

describe("Vite modulePreload, chunk coalescing, and dev gallery gating", () => {
  test("build.modulePreload preserves HTML entry preloads and strips JS deps from dynamic import mapDeps while keeping CSS", () => {
    const mp = config.build?.modulePreload;
    expect(mp && typeof mp === "object" && typeof mp.resolveDependencies === "function").toBe(true);
    if (!mp || typeof mp !== "object" || !mp.resolveDependencies) return;
    const deps = ["assets/a-12345678.js", "assets/b-12345678.css", "assets/c-12345678.js"];
    expect(mp.resolveDependencies("assets/main.js", deps, { hostId: "index.html", hostType: "html" })).toEqual(deps);
    expect(
      mp.resolveDependencies("assets/route.js", deps, { hostId: "assets/app-initial.js", hostType: "js" }),
    ).toEqual(["assets/b-12345678.css"]);
  });

  test("firstScreenChunks coalesces shared UI and workspace modules into ui-shared, workspace-shared, and app-shared without pulling auth/errors", () => {
    const split = (route: string) => `${join(SRC_DIR, `routes/${route}.tsx`)}?tsr-split=component`;
    const repoRoot = join(WEB_DIR, "../..");
    const uiDialog = join(repoRoot, "packages/ui/src/components/Dialog.tsx");
    const uiLoginChip = join(repoRoot, "packages/ui/src/components/BootChip.tsx");
    const uiPixelHelper = join(repoRoot, "packages/ui/src/brand/doug-outline.ts");
    const uiPixelSpinner = join(repoRoot, "packages/ui/src/components/PixelSpinner.tsx");
    const wsShared = join(SRC_DIR, "components/TaskBits.tsx");
    const appShared = join(repoRoot, "packages/client/src/api/feature-queries.ts");
    const clientErrors = join(repoRoot, "packages/client/src/lib/errors.ts");

    const imports: Record<string, { importedIds: string[]; code?: string }> = {
      [split("org.$orgId")]: { importedIds: [appShared, uiDialog, uiLoginChip, uiPixelSpinner, clientErrors] },
      [join(SRC_DIR, "pages/ChannelPage.tsx")]: { importedIds: [wsShared, appShared, uiDialog] },
      [join(SRC_DIR, "pages/LabHome.tsx")]: { importedIds: [wsShared] },
      [split("onboarding")]: { importedIds: [appShared, uiDialog, clientErrors] },
      [split("login")]: { importedIds: [uiLoginChip] },
      [uiDialog]: { importedIds: [uiPixelSpinner], code: "x".repeat(5000) },
      [uiLoginChip]: { importedIds: [], code: "x".repeat(5000) },
      [uiPixelSpinner]: { importedIds: [uiPixelHelper], code: "x".repeat(5000) },
      [uiPixelHelper]: { importedIds: [], code: "x".repeat(5000) },
      [wsShared]: { importedIds: [], code: "x".repeat(5000) },
      [appShared]: { importedIds: [uiDialog], code: "x".repeat(5000) },
      [clientErrors]: { importedIds: [], code: "x".repeat(5000) },
    };
    const graph = { getModuleInfo: (id: string) => imports[id] ?? null };
    const grouping = firstScreenChunks(SRC_DIR);

    expect(grouping.name(uiDialog, graph)).toBe("ui-shared");
    expect(grouping.name(wsShared, graph)).toBe("workspace-shared");
    expect(grouping.name(appShared, graph)).toBe("app-shared");
    // Auth, dedicated pixels deps, and dynamically imported errors.ts stay isolated.
    expect(grouping.name(uiLoginChip, graph)).toBeNull();
    expect(grouping.name(uiPixelHelper, graph)).toBeNull();
    expect(grouping.name(clientErrors, graph)).toBeNull();
  });

  test("importLoop detects cycles across ui-shared, workspace-shared, and app-shared", () => {
    const chunks = new Map([
      ["ui-shared-1.js", { name: "ui-shared", imports: ["app-shared-1.js"] }],
      ["app-shared-1.js", { name: "app-shared", imports: ["ui-shared-1.js"] }],
    ]);
    expect(importLoop(chunks, ["ui-shared", "workspace-shared", "app-shared"])).toEqual([
      "ui-shared-1.js",
      "app-shared-1.js",
      "ui-shared-1.js",
    ]);
  });

  test("dev.gallery.tsx gates GalleryPage behind import.meta.env.DEV and preloadRoutes omits it from ROUTE_FILES", () => {
    const galleryRoute = readFileSync(join(SRC_DIR, "routes/dev.gallery.tsx"), "utf8");
    expect(galleryRoute).not.toMatch(/import\s*\{[^}]*GalleryPage[^}]*\}\s*from/);
    expect(galleryRoute).toContain("import.meta.env.DEV");

    const plugin = preloadRoutes();
    (plugin.configResolved as unknown as (cfg: { base: string }) => void)({ base: "/" });
    const hook = plugin.transformIndexHtml as unknown as {
      handler: (html: string, ctx: { bundle: Record<string, unknown> }) => string;
    };
    const bundle = {
      gallery: {
        type: "chunk",
        fileName: "assets/dev.gallery-1.js",
        facadeModuleId: "/repo/apps/web/src/routes/dev.gallery.tsx?tsr-split=component",
        imports: [],
      },
      login: {
        type: "chunk",
        fileName: "assets/login-1.js",
        facadeModuleId: "/repo/apps/web/src/routes/login.tsx?tsr-split=component",
        imports: [],
      },
    };
    const list = JSON.parse(hook.handler(ROUTE_FILES, { bundle })) as { files: string[]; routes: [string, number[]][] };
    expect(list.routes.some(([pattern]) => pattern.includes("gallery"))).toBe(false);
    expect(list.routes.some(([pattern]) => pattern.includes("login"))).toBe(true);
  });
});

describe("Critical CSS @font-face retention and Frame-0 boot SVG polish", () => {
  test("keeps Inter, Manrope, JetBrains Mono, Funnel Display, and Doto @font-face rules in critical CSS with zero in deferred", () => {
    const css = [
      "@font-face{font-family:Inter Variable;src:url(/assets/inter.woff2) format('woff2');}",
      "@font-face{font-family:Manrope Variable;src:url(/assets/manrope.woff2) format('woff2');}",
      "@font-face{font-family:JetBrains Mono Variable;src:url(/assets/jb.woff2) format('woff2');}",
      "@font-face{font-family:Funnel Display;src:url(/assets/funnel.woff2) format('woff2');}",
      "@font-face{font-family:Doto;src:url(/assets/doto.woff2) format('woff2');}",
      ".boot{opacity:1}.deferred-only{color:red}",
    ].join("");
    const { critical, deferred } = splitCriticalCss(css);
    expect((critical.match(/@font-face\b/g) ?? []).length).toBe(5);
    expect((deferred.match(/@font-face\b/g) ?? []).length).toBe(0);
    for (const family of ["Inter Variable", "Manrope Variable", "JetBrains Mono Variable", "Funnel Display", "Doto"]) {
      expect(critical).toContain(family);
      expect(deferred).not.toContain(family);
    }
  });

  test("removeBootSvgGaussianFilters strips dual feGaussianBlur filters from the Frame-0 boot SVG while preserving the logo and eyes", () => {
    const stripped = removeBootSvgGaussianFilters(INDEX_HTML);
    const bootMark = /<!-- dougbot:boot -->([\s\S]*?)<!-- \/dougbot:boot -->/.exec(stripped)?.[1] ?? "";
    expect(stripped).not.toContain("feGaussianBlur");
    expect(bootMark).not.toContain('id="btf"');
    expect(bootMark).not.toContain('id="btg"');
    expect(bootMark).not.toContain('filter="url(#btg)"');
    expect(bootMark).not.toContain('filter="url(#btf)"');
    expect(bootMark).toContain('class="boot__logo"');
    expect(bootMark).toContain('fill="#0A0A0A"');
    expect(bootMark).toContain('<b class="boot__name">DougBot</b>');
  });

  test("index.html marks deferred CSS route preloads with fetchPriority=low", () => {
    const pages = {
      files: ["/assets/shell.js", "/assets/shell.css"],
      routes: [["^/org/[^/]+(?:/|$)", [0, 1]]],
    };
    const doc = new DOMParser().parseFromString(INDEX_HTML.replace(ROUTE_FILES, JSON.stringify(pages)), "text/html");
    const created: Array<{ rel: string; as: string; href: string; fetchPriority?: string; crossOrigin?: string }> = [];
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = ((tag: string) => {
      const el = origCreate(tag) as HTMLElement & {
        rel: string;
        as: string;
        href: string;
        fetchPriority?: string;
        crossOrigin?: string;
      };
      if (tag === "link") created.push(el);
      return el;
    }) as typeof doc.createElement;
    const globals = {
      window: {},
      document: doc,
      location: { href: "https://app.example/org/o1/home", pathname: "/org/o1/home", reload: () => {} },
      navigator: { languages: ["en"], language: "en" },
      localStorage: { getItem: () => null },
      sessionStorage: { getItem: () => null, setItem: () => {} },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
    };
    for (const script of doc.querySelectorAll("script:not([src])")) {
      new Function(...Object.keys(globals), script.textContent ?? "")(...Object.values(globals));
    }
    const cssLink = created.find((l) => l.href.endsWith(".css"));
    const jsLink = created.find((l) => l.href.endsWith(".js"));
    expect(cssLink?.rel).toBe("preload");
    expect(cssLink?.as).toBe("style");
    expect(cssLink?.fetchPriority).toBe("low");
    expect(jsLink?.rel).toBe("modulepreload");
    expect(jsLink?.fetchPriority).toBe("low");
  });
});

describe("DM cold-boot T=0 channel cache and route cold-boot optimizations", () => {
  test("seedBoot caches orgId:type:id -> dmChannelId in capped localStorage (max 50) without throwing on storage failure", () => {
    const qc = new QueryClient();
    const dms = Array.from({ length: 60 }, (_, i) => ({
      channelId: `ch-${i}`,
      with: { type: i % 2 === 0 ? "agent" : "person", id: `id-${i}` },
    }));
    const payload = {
      parts: {
        dms: { status: 200, body: { dms } },
      },
    } as unknown as WorkspaceBoot;

    seedBoot(qc, "org-1", payload, undefined, ["dms"]);
    const saved = JSON.parse(localStorage.getItem(DM_CHANNELS_STORAGE_KEY) ?? "{}") as Record<string, string>;
    const entries = Object.entries(saved);
    expect(entries.length).toBe(DM_CHANNELS_MAX);
    // Most recent DMs (at index 0..49) are preserved; oldest (50..59) are trimmed.
    expect(saved["org-1:agent:id-0"]).toBe("ch-0");
    expect(saved["org-1:person:id-49"]).toBe("ch-49");
    expect(saved["org-1:agent:id-50"]).toBeUndefined();

    // Throwing storage never breaks rememberDmChannels.
    const origSet = localStorage.setItem;
    localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    try {
      expect(() =>
        rememberDmChannels("org-2", [{ channelId: "ch-x", with: { type: "agent", id: "a1" } }]),
      ).not.toThrow();
    } finally {
      localStorage.setItem = origSet;
    }
  });

  test("index.html fires DM /messages synchronously at T=0 in parallel with /me and /boot on cache hit, and refetches on stale channelId", async () => {
    const runEarly = (pathname: string, cachedMap: Record<string, string> | null, bootDms: unknown[]) => {
      const doc = new DOMParser().parseFromString(INDEX_HTML, "text/html");
      const script = [...doc.querySelectorAll("script:not([src])")].find((s) =>
        s.textContent?.includes("__agentesEarlyFetch"),
      );
      const calls: string[] = [];
      let resolveBoot!: (res: Response) => void;
      const win: Record<string, unknown> = {
        fetch: (url: string) => {
          calls.push(url);
          if (url.endsWith("/boot")) {
            return new Promise<Response>((r) => {
              resolveBoot = r;
            });
          }
          return Promise.resolve(new Response("{}"));
        },
      };
      win.parent = win;
      const globals = {
        window: win,
        document: doc,
        location: { pathname, search: "" },
        localStorage: {
          getItem: (key: string) => (key === DM_CHANNELS_STORAGE_KEY && cachedMap ? JSON.stringify(cachedMap) : null),
        },
      };
      new Function(...Object.keys(globals), script?.textContent ?? "")(...Object.values(globals));
      const syncCalls = [...calls];
      const settleBoot = async () => {
        resolveBoot(new Response(JSON.stringify({ parts: { dms: { status: 200, body: { dms: bootDms } } } })));
        await Bun.sleep(5);
        return [...calls];
      };
      return { syncCalls, settleBoot };
    };

    // Cache hit: /messages fires synchronously at T=0 alongside /me and /boot, and is not duplicated after /boot.
    const hit = runEarly("/org/o1/dm/agent/a1", { "o1:agent:a1": "ch-cached" }, [
      { channelId: "ch-cached", with: { type: "agent", id: "a1" } },
    ]);
    expect(hit.syncCalls).toEqual([
      "/api/app/me",
      "/api/app/organizations/o1/boot",
      "/api/app/organizations/o1/channels/ch-cached/messages?limit=100&include=cards",
    ]);
    expect(await hit.settleBoot()).toEqual(hit.syncCalls);

    // Stale cache: /boot resolves with a new channelId, firing the updated /messages request.
    const stale = runEarly("/org/o1/dm/person/u2", { "o1:person:u2": "ch-old" }, [
      { channelId: "ch-new", with: { type: "person", id: "u2" } },
    ]);
    expect(stale.syncCalls).toContain("/api/app/organizations/o1/channels/ch-old/messages?limit=100&include=cards");
    expect(await stale.settleBoot()).toContain(
      "/api/app/organizations/o1/channels/ch-new/messages?limit=100&include=cards",
    );

    // Unsafe cached channelId is ignored at T=0.
    const unsafe = runEarly("/org/o1/dm/agent/a1", { "o1:agent:a1": "../evil?x=1" }, [
      { channelId: "ch-safe", with: { type: "agent", id: "a1" } },
    ]);
    expect(unsafe.syncCalls).toEqual(["/api/app/me", "/api/app/organizations/o1/boot"]);
    expect(await unsafe.settleBoot()).toContain(
      "/api/app/organizations/o1/channels/ch-safe/messages?limit=100&include=cards",
    );
  });

  test("org.$orgId skips desktop-only sidebar/rail readiness on compact viewports and DM routes lazy-load DmPage and AutoCall", () => {
    const orgRoute = readFileSync(join(SRC_DIR, "routes/org.$orgId.tsx"), "utf8");
    expect(orgRoute).toContain('import { COMPACT_QUERY } from "@/components/nav-id"');
    expect(orgRoute).toContain("window.matchMedia(COMPACT_QUERY).matches");
    expect(orgRoute).toContain("compact");

    const agentDm = readFileSync(join(SRC_DIR, "routes/org.$orgId.dm.agent.$agentId.tsx"), "utf8");
    const personDm = readFileSync(join(SRC_DIR, "routes/org.$orgId.dm.person.$userId.tsx"), "utf8");
    expect(agentDm).not.toMatch(/import\s*\{[^}]*DmPage[^}]*\}\s*from\s*["']@\/pages\/DmPage["']/);
    expect(agentDm).not.toMatch(/import\s*\{[^}]*AutoCall[^}]*\}\s*from\s*["']@\/live-voice\/AutoCall["']/);
    expect(agentDm).toContain("LazyDmPage");
    expect(agentDm).toContain("LazyAutoCall");
    expect(personDm).not.toMatch(/import\s*\{[^}]*DmPage[^}]*\}\s*from\s*["']@\/pages\/DmPage["']/);
    expect(personDm).toContain("LazyDmPage");
  });
});

describe("Service Worker caches.open() memoization (public/sw.js)", () => {
  const ORIGIN = "https://app.test";

  function createSwHarness({ failFirstOpen = false } = {}) {
    const listeners = new Map<string, (event: unknown) => void>();
    const entries = new Map<string, Response>();
    let openCalls = 0;
    let shouldFail = failFirstOpen;
    const caches = {
      async open(_name: string) {
        openCalls++;
        if (shouldFail) {
          shouldFail = false;
          throw new Error("temporary cache error");
        }
        return {
          match: async (req: string | { url: string }) => {
            const path = new URL(typeof req === "string" ? req : req.url, ORIGIN).pathname;
            return entries.get(path)?.clone();
          },
          put: async (req: string | { url: string }, res: Response) => {
            const path = new URL(typeof req === "string" ? req : req.url, ORIGIN).pathname;
            entries.set(path, res);
          },
          delete: async () => false,
          keys: async () => [...entries.keys()].map((p) => ({ url: ORIGIN + p })),
        };
      },
      keys: async () => ["dougbot-assets-v1"],
      delete: async () => true,
    };
    const fetch = async (req: string | { url: string }) => {
      const path = new URL(typeof req === "string" ? req : req.url, ORIGIN).pathname;
      const res = new Response(`body:${path}`, { status: 200 });
      Object.defineProperty(res, "type", { value: "basic" });
      return res;
    };
    const self = {
      location: { origin: ORIGIN },
      addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
      skipWaiting: () => {},
      clients: { claim: async () => {} },
    };
    new Function("self", "caches", "fetch", SW_SOURCE)(self, caches, fetch);

    const fetchAsset = async (path: string) => {
      let answer: Promise<Response> | null = null;
      listeners.get("fetch")?.({
        request: { url: ORIGIN + path, method: "GET", mode: "cors", destination: "script", cache: "default" },
        respondWith: (p: Promise<Response>) => {
          answer = p;
        },
        waitUntil: () => {},
      });
      return answer ? await (answer as Promise<Response>) : null;
    };

    const activate = async () => {
      const waits: Promise<unknown>[] = [];
      listeners.get("activate")?.({
        waitUntil: (p: Promise<unknown>) => waits.push(p),
      });
      await Promise.all(waits);
    };

    return { fetchAsset, activate, openCalls: () => openCalls };
  }

  test("250 warm-boot immutable asset fetches call caches.open(ASSETS_CACHE) only once (250 -> 1)", async () => {
    const sw = createSwHarness();
    const responses = await Promise.all(
      Array.from({ length: 250 }, (_, i) => sw.fetchAsset(`/assets/chunk-${i}-abcdefgh.js`)),
    );
    expect(responses.every((r) => r?.ok)).toBe(true);
    expect(sw.openCalls()).toBe(1);

    // Subsequent warm hits reuse the exact same memoized handle.
    const cached = await sw.fetchAsset("/assets/chunk-0-abcdefgh.js");
    expect(await cached?.text()).toBe("body:/assets/chunk-0-abcdefgh.js");
    expect(sw.openCalls()).toBe(1);

    // Activate resets the handle cleanly so the next fetch reopens it.
    await sw.activate();
    await sw.fetchAsset("/assets/chunk-1-abcdefgh.js");
    expect(sw.openCalls()).toBe(2);
  });

  test("resets the memoized caches.open() promise on rejection so subsequent requests recover", async () => {
    const sw = createSwHarness({ failFirstOpen: true });
    await expect(sw.fetchAsset("/assets/chunk-0-abcdefgh.js")).rejects.toThrow("temporary cache error");
    expect(sw.openCalls()).toBe(1);

    const ok = await sw.fetchAsset("/assets/chunk-0-abcdefgh.js");
    expect(ok?.ok).toBe(true);
    expect(sw.openCalls()).toBe(2);
  });
});
