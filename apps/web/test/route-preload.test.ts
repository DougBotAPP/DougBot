import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { preloadRoutes, ROUTE_FILES, routeFileOf, routePattern } from "../vite-route-preload";

const INDEX = readFileSync(join(import.meta.dir, "../index.html"), "utf8");

const matches = (file: string, path: string) => new RegExp(routePattern(file) ?? "$^").test(path);

describe("a route's page loads beside the app (vite-route-preload.ts)", () => {
  test("only a direct routines link starts the list with boot, never before an account switch", () => {
    const requests = (pathname: string, search = "") => {
      const doc = new DOMParser().parseFromString(INDEX, "text/html");
      const calls: string[] = [];
      const script = [...doc.querySelectorAll("script:not([src])")].find((item) =>
        item.textContent?.includes("__agentesEarlyFetch"),
      );
      const globals = {
        window: { fetch: (url: string) => calls.push(url) },
        document: doc,
        location: { pathname, search },
        localStorage: { getItem: () => null },
      };
      new Function(...Object.keys(globals), script?.textContent ?? "")(...Object.values(globals));
      return calls.filter((path) => path.endsWith("/routines"));
    };
    expect(requests("/org/a1/routines", "?open=job")).toEqual(["/api/app/organizations/a1/routines"]);
    expect(requests("/org/b2/routines/")).toEqual(["/api/app/organizations/b2/routines"]);
    expect(requests("/org/a1/routines", "?as=other")).toEqual([]);
    expect(requests("/org/a1/routines-other")).toEqual([]);
    expect(requests("/org/a1/c/b2")).toEqual([]);
  });

  test("each route file answers its addresses", () => {
    expect(matches("org.$orgId.tsx", "/org/a1/c/b2")).toBe(true);
    expect(matches("org.$orgId.tsx", "/org")).toBe(false);
    expect(matches("org.$orgId.c.$channelId.tsx", "/org/a1/c/b2")).toBe(true);
    expect(matches("org.$orgId.c.$channelId.tsx", "/org/a1/dm/agent/b2")).toBe(false);
    expect(matches("org.$orgId.index.tsx", "/org/a1")).toBe(true);
    expect(matches("org.$orgId.index.tsx", "/org/a1/")).toBe(true);
    expect(matches("org.$orgId.index.tsx", "/org/a1/team")).toBe(false);
    expect(matches("org.$orgId.settings_.$section.tsx", "/org/a1/settings/usage")).toBe(true);
    expect(matches("index.tsx", "/")).toBe(true);
    expect(matches("index.tsx", "/login")).toBe(false);
    expect(routePattern("__root.tsx")).toBeNull();
  });

  test("a split page's chunk names its route file", () => {
    expect(routeFileOf("/srv/app/apps/web/src/routes/org.$orgId.tsx?tsr-split=component")).toBe("org.$orgId.tsx");
    expect(routeFileOf("/srv/app/apps/web/src/routes/org.$orgId.tsx")).toBeNull();
    expect(routeFileOf("/srv/app/apps/web/src/pages/TeamPage.tsx")).toBeNull();
  });

  test("the list holds each page's files the first load lacks, with their stylesheets", () => {
    const plugin = preloadRoutes();
    (plugin.configResolved as unknown as (config: { base: string }) => void)({ base: "/" });
    const chunk = (fileName: string, facadeModuleId: string | null, imports: string[] = [], css: string[] = []) => ({
      type: "chunk",
      fileName,
      facadeModuleId,
      imports,
      isEntry: false,
      viteMetadata: { importedCss: new Set(css) },
    });
    const R = "/srv/app/apps/web/src/routes/";
    const bundle = {
      main: chunk("assets/main-1.js", "/srv/app/apps/web/index.html", ["assets/react-2.js"]),
      react: chunk("assets/react-2.js", null),
      shell: chunk(
        "assets/shell-3.js",
        `${R}org.$orgId.tsx?tsr-split=component`,
        ["assets/react-2.js", "assets/kit-4.js"],
        ["assets/shell-3.css"],
      ),
      kit: chunk("assets/kit-4.js", null),
      chat: chunk("assets/chat-5.js", `${R}org.$orgId.c.$channelId.tsx?tsr-split=component`, ["assets/kit-4.js"]),
    };
    const hook = plugin.transformIndexHtml as unknown as {
      handler: (html: string, ctx: { bundle: typeof bundle; chunk: { fileName: string } }) => string;
    };
    const out = hook.handler(`x(${ROUTE_FILES})`, { bundle, chunk: { fileName: "assets/main-1.js" } });
    const list = JSON.parse(out.slice(2, -1)) as { files: string[]; routes: [string, number[]][] };
    const of = (path: string) =>
      list.routes.filter(([p]) => new RegExp(p).test(path)).flatMap(([, places]) => places.map((i) => list.files[i]));
    expect(new Set(of("/org/a1/c/b2"))).toEqual(
      new Set(["/assets/shell-3.js", "/assets/shell-3.css", "/assets/kit-4.js", "/assets/chat-5.js"]),
    );
    expect(of("/login")).toEqual([]);
  });

  test("deduplicates shared CSS within a route and skips empty boot-style placeholders", () => {
    const plugin = preloadRoutes();
    (plugin.configResolved as unknown as (config: { base: string }) => void)({ base: "/" });
    const chunk = (fileName: string, facadeModuleId: string | null, imports: string[] = [], css: string[] = []) => ({
      type: "chunk",
      fileName,
      facadeModuleId,
      imports,
      isEntry: false,
      viteMetadata: { importedCss: new Set(css) },
    });
    const R = "/srv/app/apps/web/src/routes/";
    const bundle = {
      main: chunk("assets/main-1.js", "/srv/app/apps/web/index.html", []),
      shell: chunk(
        "assets/shell-3.js",
        `${R}org.$orgId.tsx?tsr-split=component`,
        ["assets/kit-4.js"],
        ["assets/shared.css", "assets/_doug-boot-style-abc.css"],
      ),
      kit: chunk("assets/kit-4.js", null, [], ["assets/shared.css", "assets/empty.css"]),
      bootCss: { type: "asset", fileName: "assets/_doug-boot-style-abc.css", source: "\n" },
      emptyCss: { type: "asset", fileName: "assets/empty.css", source: "   " },
      sharedCss: { type: "asset", fileName: "assets/shared.css", source: ".a{color:red}" },
    };
    const hook = plugin.transformIndexHtml as unknown as {
      handler: (html: string, ctx: { bundle: typeof bundle; chunk: { fileName: string } }) => string;
    };
    const out = hook.handler(`x(${ROUTE_FILES})`, { bundle, chunk: { fileName: "assets/main-1.js" } });
    const list = JSON.parse(out.slice(2, -1)) as { files: string[]; routes: [string, number[]][] };
    const [, indices] = list.routes[0] ?? ["", []];
    const resolved = indices.map((i) => list.files[i]);
    expect(resolved).toEqual(["/assets/shell-3.js", "/assets/shared.css", "/assets/kit-4.js"]);
  });

  test("index.html preloads the files of the routes the address opens, once each, and none elsewhere", () => {
    const pages = {
      files: ["/assets/shell.js", "/assets/kit.js", "/assets/chat.js", "/assets/shell.css"],
      routes: [
        ["^/org/[^/]+(?:/|$)", [0, 1, 3]],
        ["^/org/[^/]+/c/[^/]+(?:/|$)", [2, 1]],
      ],
    };
    const linksAt = (pathname: string) => {
      const doc = new DOMParser().parseFromString(INDEX.replace(ROUTE_FILES, JSON.stringify(pages)), "text/html");
      const globals = {
        window: {},
        document: doc,
        location: { href: `https://app.example${pathname}`, pathname, reload: () => {} },
        navigator: { languages: ["en"], language: "en" },
        localStorage: { getItem: () => null },
        sessionStorage: { getItem: () => null, setItem: () => {} },
        matchMedia: () => ({ matches: false }),
        addEventListener: () => {},
      };
      for (const script of doc.querySelectorAll("script:not([src])"))
        new Function(...Object.keys(globals), script.textContent ?? "")(...Object.values(globals));
      return [...doc.querySelectorAll('link[rel="modulepreload"], link[rel="preload"]')].map(
        (l) => `${l.getAttribute("rel")} ${l.getAttribute("href")}`,
      );
    };
    expect(linksAt("/org/a1/c/b2")).toEqual([
      "modulepreload /assets/shell.js",
      "modulepreload /assets/kit.js",
      "preload /assets/shell.css",
      "modulepreload /assets/chat.js",
    ]);
    expect(linksAt("/login")).toEqual([]);
  });
});

test("the first screen's files are all listed, its pages' own included; another large page lists only its own", () => {
  const parts = Array.from({ length: 60 }, (_, i) => ({
    type: "chunk",
    fileName: `part-${i}.js`,
    facadeModuleId: null,
    imports: [],
  }));
  const route = (file: string) => ({
    type: "chunk",
    fileName: `${file}.js`,
    facadeModuleId: `/repo/apps/web/src/routes/${file}.tsx?tsr-split=component`,
    imports: parts.map((p) => p.fileName),
  });
  const page = (path: string) => ({
    type: "chunk",
    fileName: `${path.split("/").at(-1)}.js`,
    facadeModuleId: `/repo/apps/web/src/${path}.tsx`,
    imports: ["part-0.js"],
  });
  const hook = preloadRoutes().transformIndexHtml as unknown as {
    handler: (html: string, ctx: { bundle: unknown }) => string;
  };
  const bundle = [
    ...parts,
    route("org.$orgId"),
    route("org.$orgId.dm.agent.$agentId"),
    route("org.$orgId.c.$channelId"),
    route("org.$orgId.settings"),
    route("org.$orgId.home"),
    page("pages/LabHome"),
    page("components/lab/LabShell"),
    page("pages/DmPage"),
    page("pages/ChannelPage"),
  ];
  const list = JSON.parse(hook.handler(ROUTE_FILES, { bundle })) as { files: string[]; routes: [string, number[]][] };
  const of = (route: string) => {
    const [, places] = list.routes.find(([p]) => p === routePattern(`${route}.tsx`)) ?? [];
    return (places ?? []).map((i) => list.files[i]);
  };
  const all = parts.map((p) => `/${p.fileName}`);
  expect(new Set(of("org.$orgId"))).toEqual(new Set([...all, "/org.$orgId.js", "/LabShell.js"]));
  expect(new Set(of("org.$orgId.home"))).toEqual(new Set([...all, "/org.$orgId.home.js", "/LabHome.js"]));
  expect(new Set(of("org.$orgId.dm.agent.$agentId"))).toEqual(
    new Set([...all, "/org.$orgId.dm.agent.$agentId.js", "/DmPage.js"]),
  );
  expect(new Set(of("org.$orgId.c.$channelId"))).toEqual(
    new Set([...all, "/org.$orgId.c.$channelId.js", "/ChannelPage.js"]),
  );
  expect(of("org.$orgId.settings")).toEqual(["/org.$orgId.settings.js"]);
});

test("a direct conversation's messages are asked for as soon as the boot says which it is", async () => {
  const requests = async (pathname: string, dms: unknown[]) => {
    const doc = new DOMParser().parseFromString(INDEX, "text/html");
    const calls: string[] = [];
    const script = [...doc.querySelectorAll("script:not([src])")].find((item) =>
      item.textContent?.includes("__agentesEarlyFetch"),
    );
    const win: Record<string, unknown> = {
      fetch: async (url: string) => {
        calls.push(url);
        return new Response(JSON.stringify({ parts: { dms: { status: 200, body: { dms } } } }));
      },
    };
    win.parent = win;
    const globals = {
      window: win,
      document: doc,
      location: { pathname, search: "" },
      localStorage: { getItem: () => null },
    };
    new Function(...Object.keys(globals), script?.textContent ?? "")(...Object.values(globals));
    await Bun.sleep(5);
    // The app still reads the boot's answer itself.
    const early = win.__agentesEarlyFetch as Record<string, Promise<Response>>;
    expect((await early["/api/app/organizations/a1/boot"])?.bodyUsed).toBe(false);
    return calls.filter((url) => url.includes("/messages"));
  };
  const dms = [
    { with: { type: "person", id: "b2" }, channelId: "c-person" },
    { with: { type: "agent", id: "b2" }, channelId: "c-agent" },
  ];
  // The address `fastMessagesQuery` asks: any other would be a second request.
  expect(await requests("/org/a1/dm/agent/b2", dms)).toEqual([
    "/api/app/organizations/a1/channels/c-agent/messages?limit=100&include=cards",
  ]);
  expect(await requests("/org/a1/dm/person/b2", dms)).toEqual([
    "/api/app/organizations/a1/channels/c-person/messages?limit=100&include=cards",
  ]);
  expect(await requests("/org/a1/dm/agent/new", dms)).toEqual([]);
  expect(await requests("/org/a1/issues", dms)).toEqual([]);
});
