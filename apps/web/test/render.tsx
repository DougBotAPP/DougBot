import { afterAll, afterEach, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import type { ApiClient, SocketFactory } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { domWindow } from "@dougbot/ui/testing/dom";
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { plugin } from "bun";
import { type ReactNode, StrictMode, useEffect } from "react";
import { AppProviders, type AppServices } from "@/app/providers";
import { createQueryClient } from "@/app/query-client";
import type { RouterContext } from "@/app/router-context";
import { backToSignIn } from "@/app/unauthorized";
import type { AuthClient } from "@/auth/client";
import { onScreen as shown } from "@/chat/on-screen";
import { OrgProvider } from "@/components/org-context";
import { loadSidebarState } from "@/components/shell-events";
import { forgetComposerDrafts } from "@/hooks/useComposerDraft";
import { createI18n, type LocaleCode, setLocale } from "@/i18n";
import { dougMomentNow, endDougMoment } from "@/lib/doug-moments";
import { loadPaneWidth } from "@/lib/right-pane-width";
import { loadSidebarWidths } from "@/lib/sidebar-width";
import { STORAGE_KEYS, sessionStore } from "@/lib/storage";
import { createToastStore } from "@/lib/toast";
import { RealtimeProvider } from "@/realtime/context";
import { fakeLiveOf, ORG_ID } from "./fake-api";
import { createFakeAuth } from "./fake-auth";
import { fakeSockets } from "./fake-socket";

const activeQueryClients = new Set<AppServices["queryClient"]>();
const activeRouters = new Set<{ clearCache: () => void }>();

afterEach(() => {
  if (activeQueryClients.size === 0 && activeRouters.size === 0) return;
  // Unmount rendered trees first so clearing QueryClient does not notify still-mounted observers.
  cleanup();
  for (const qc of activeQueryClients) qc.clear();
  activeQueryClients.clear();
  for (const r of activeRouters) r.clearCache();
  activeRouters.clear();
});

const pendingRouteLoads = new Set<Promise<unknown>>();
const routeImplSources = new Map<string, string>();
let routeSplitRegistered = false;
let routeTreePromise: Promise<typeof import("@/routeTree.gen").routeTree> | null = null;

/** Advances past comments, string/template literals, or regex literals starting at `i`. */
function skipNonCode(src: string, i: number, prevTokenChar: string): number {
  const ch = src[i];
  const next = src[i + 1];
  if (ch === "/" && next === "/") {
    const nl = src.indexOf("\n", i + 2);
    return nl === -1 ? src.length : nl + 1;
  }
  if (ch === "/" && next === "*") {
    const end = src.indexOf("*/", i + 2);
    return end === -1 ? src.length : end + 2;
  }
  if (ch === "'" || ch === '"') {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") j += 2;
      else if (src[j] === ch) return j + 1;
      else j++;
    }
    return src.length;
  }
  if (ch === "`") {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") j += 2;
      else if (src[j] === "`") return j + 1;
      else if (src[j] === "$" && src[j + 1] === "{") {
        const close = findMatching(src, j + 1, "{", "}");
        j = close === -1 ? src.length : close + 1;
      } else j++;
    }
    return src.length;
  }
  if (ch === "/" && "=(,:!&|?;{[}\n".includes(prevTokenChar)) {
    let j = i + 1;
    let inClass = false;
    while (j < src.length) {
      if (src[j] === "\\") j += 2;
      else if (src[j] === "[") {
        inClass = true;
        j++;
      } else if (src[j] === "]") {
        inClass = false;
        j++;
      } else if (src[j] === "/" && !inClass) {
        j++;
        while (j < src.length && /[a-z]/i.test(src[j] ?? "")) j++;
        return j;
      } else if (src[j] === "\n") {
        return i + 1;
      } else j++;
    }
  }
  return i;
}

function findMatching(src: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  let prev = "(";
  for (let i = openIdx; i < src.length; ) {
    const skipped = skipNonCode(src, i, prev);
    if (skipped !== i) {
      i = skipped;
      prev = ")";
      continue;
    }
    const ch = src[i] ?? "";
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
    if (!/\s/.test(ch)) prev = ch;
    i++;
  }
  return -1;
}

interface PropSpan {
  key: string;
  start: number;
  end: number;
}

function parseObjectProps(src: string, braceStart: number, braceEnd: number): PropSpan[] {
  const props: PropSpan[] = [];
  let i = braceStart + 1;
  let prev = "{";
  while (i < braceEnd) {
    while (i < braceEnd) {
      if (/\s|,/.test(src[i] ?? "")) {
        i++;
        continue;
      }
      if (src[i] === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
        i = skipNonCode(src, i, prev);
        continue;
      }
      break;
    }
    if (i >= braceEnd) break;
    const propStart = i;
    if (src.startsWith("...", i)) {
      let depth = 0;
      prev = ".";
      while (i < braceEnd) {
        const s = skipNonCode(src, i, prev);
        if (s !== i) {
          i = s;
          prev = ")";
          continue;
        }
        const ch = src[i] ?? "";
        if (ch === "{" || ch === "(" || ch === "[") depth++;
        else if (ch === "}" || ch === ")" || ch === "]") depth--;
        else if (ch === "," && depth === 0) break;
        if (!/\s/.test(ch)) prev = ch;
        i++;
      }
      continue;
    }
    const keyMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i, braceEnd));
    if (!keyMatch) break;
    const key = keyMatch[0];
    i += key.length;
    while (i < braceEnd && /\s/.test(src[i] ?? "")) i++;
    if (src[i] === ":") {
      i++;
      while (i < braceEnd && /\s/.test(src[i] ?? "")) i++;
      let depth = 0;
      prev = ":";
      while (i < braceEnd) {
        const s = skipNonCode(src, i, prev);
        if (s !== i) {
          i = s;
          prev = ")";
          continue;
        }
        const ch = src[i] ?? "";
        if (ch === "{" || ch === "(" || ch === "[") depth++;
        else if (ch === "}" || ch === ")" || ch === "]") {
          if (depth === 0) break;
          depth--;
        } else if (ch === "," && depth === 0) break;
        if (!/\s/.test(ch)) prev = ch;
        i++;
      }
      props.push({ key, start: propStart, end: i });
    } else if (src[i] === "(") {
      const closeParen = findMatching(src, i, "(", ")");
      if (closeParen === -1) break;
      let bodyStart = closeParen + 1;
      while (bodyStart < braceEnd && src[bodyStart] !== "{") bodyStart++;
      const closeBody = findMatching(src, bodyStart, "{", "}");
      if (closeBody === -1) break;
      i = closeBody + 1;
      props.push({ key, start: propStart, end: i });
    } else {
      props.push({ key, start: propStart, end: i });
    }
  }
  return props;
}

function collectIdentifiers(code: string): Set<string> {
  let clean = "";
  let prev = ";";
  for (let i = 0; i < code.length; ) {
    const ch = code[i] ?? "";
    const skipped = skipNonCode(code, i, prev);
    if (skipped !== i) {
      clean += " ";
      i = skipped;
      prev = ")";
      continue;
    }
    clean += ch;
    if (!/\s/.test(ch)) prev = ch;
    i++;
  }
  const ids = new Set<string>();
  for (const m of clean.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g)) ids.add(m[0]);
  return ids;
}

interface TopStmt {
  kind: "import" | "type" | "route" | "decl" | "other";
  start: number;
  end: number;
  text: string;
  names: string[];
  exported: boolean;
}

function splitTopLevelStatements(src: string): TopStmt[] {
  const stmts: TopStmt[] = [];
  let i = 0;
  while (i < src.length) {
    while (i < src.length) {
      if (/\s|;/.test(src[i] ?? "")) {
        i++;
        continue;
      }
      if (src[i] === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
        i = skipNonCode(src, i, ";");
        continue;
      }
      break;
    }
    if (i >= src.length) break;
    const start = i;
    let depth = 0;
    let prev = ";";
    let sawBlockAtDepth0 = false;
    while (i < src.length) {
      const skipped = skipNonCode(src, i, prev);
      if (skipped !== i) {
        i = skipped;
        prev = ")";
        continue;
      }
      const ch = src[i] ?? "";
      if (ch === "{" || ch === "(" || ch === "[") {
        depth++;
      } else if (ch === "}" || ch === ")" || ch === "]") {
        depth--;
        if (depth === 0 && ch === "}") {
          sawBlockAtDepth0 = true;
          const head = src.slice(start, start + 40);
          if (/^(?:export\s+)?(?:async\s+function|function|interface|class)\b/.test(head)) {
            i++;
            break;
          }
        }
      } else if (ch === ";" && depth === 0) {
        i++;
        break;
      } else if (ch === "\n" && depth === 0 && sawBlockAtDepth0) {
        const rest = src.slice(i + 1).trimStart();
        if (/^(?:import|export|const|let|var|function|async\s+function|type|interface|class|\/\*|\/\/)/.test(rest)) {
          break;
        }
      }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
    const text = src.slice(start, i);
    const trimmed = text.trim();
    if (/^import\b/.test(trimmed)) {
      stmts.push({ kind: "import", start, end: i, text, names: [], exported: false });
    } else if (/^export\s+const\s+Route\s*=\s*createFileRoute\b/.test(trimmed)) {
      stmts.push({ kind: "route", start, end: i, text, names: ["Route"], exported: true });
    } else if (/^(?:export\s+)?(?:type|interface)\b/.test(trimmed)) {
      stmts.push({ kind: "type", start, end: i, text, names: [], exported: trimmed.startsWith("export ") });
    } else {
      const exported = /^export\b/.test(trimmed);
      const m =
        /^(?:export\s+)?(?:(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)|(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)|class\s+([A-Za-z_$][A-Za-z0-9_$]*))/.exec(
          trimmed,
        );
      const name = m?.[1] ?? m?.[2] ?? m?.[3];
      stmts.push({ kind: name ? "decl" : "other", start, end: i, text, names: name ? [name] : [], exported });
    }
  }
  return stmts;
}

function filterImport(importText: string, usedIds: Set<string>): string | null {
  const trimmed = importText.trim();
  if (/^import\s+type\b/.test(trimmed) || /^import\s+["']/.test(trimmed)) return trimmed;
  const fromMatch = /\bfrom\s+(["'][^"']+["'])\s*;?$/.exec(trimmed);
  if (!fromMatch) return trimmed;
  const modSpec = fromMatch[1];
  const clause = trimmed.slice("import".length, fromMatch.index).trim();
  const nsMatch = /^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(clause);
  if (nsMatch) return usedIds.has(nsMatch[1] ?? "") ? trimmed : null;

  let defaultLocal: string | null = null;
  let namedBody: string | null = null;
  const braceOpen = clause.indexOf("{");
  if (braceOpen === -1) {
    defaultLocal = clause;
  } else {
    const before = clause.slice(0, braceOpen).replace(/,\s*$/, "").trim();
    if (before) defaultLocal = before;
    const braceClose = clause.lastIndexOf("}");
    namedBody = clause.slice(braceOpen + 1, braceClose);
  }

  const keptDefault = defaultLocal && usedIds.has(defaultLocal) ? defaultLocal : null;
  const keptValueSpecs: string[] = [];
  const keptTypeSpecs: string[] = [];
  if (namedBody !== null) {
    for (const rawSpec of namedBody.split(",")) {
      const spec = rawSpec.trim();
      if (!spec) continue;
      if (spec.startsWith("type ")) {
        keptTypeSpecs.push(spec);
        continue;
      }
      const asParts = spec.split(/\s+as\s+/);
      const local = (asParts[1] ?? asParts[0] ?? "").trim();
      if (usedIds.has(local)) keptValueSpecs.push(spec);
    }
  }

  if (!keptDefault && keptValueSpecs.length === 0) {
    if (keptTypeSpecs.length > 0) {
      return `import type { ${keptTypeSpecs.map((s) => s.replace(/^type\s+/, "")).join(", ")} } from ${modSpec};`;
    }
    return null;
  }
  const allNamed = [...keptValueSpecs, ...keptTypeSpecs];
  const parts: string[] = [];
  if (keptDefault) parts.push(keptDefault);
  if (allNamed.length > 0) parts.push(`{ ${allNamed.join(", ")} }`);
  return `import ${parts.join(", ")} from ${modSpec};`;
}

const SPLIT_ROUTE_PROPS = new Set(["component", "loader", "pendingComponent", "errorComponent", "notFoundComponent"]);

/**
 * Splits a TanStack file route into a lightweight reference module (keeping `validateSearch`/`beforeLoad` eager)
 * and a virtual implementation module loaded on demand via `lazyRouteComponent`/`lazyFn`, mirroring Vite's
 * `autoCodeSplitting` inside `bun test` without running Babel.
 */
function splitRouteFile(filePath: string, src: string): { stub: string; impl: string; implPath: string } | null {
  const stmts = splitTopLevelStatements(src);
  const routeStmt = stmts.find((s) => s.kind === "route");
  if (!routeStmt) return null;

  const createIdx = routeStmt.text.indexOf("createFileRoute");
  const firstOpen = routeStmt.text.indexOf("(", createIdx);
  const firstClose = findMatching(routeStmt.text, firstOpen, "(", ")");
  if (firstClose === -1) return null;
  const secondOpen = routeStmt.text.indexOf("(", firstClose + 1);
  if (secondOpen === -1) return null;
  let objOpen = secondOpen + 1;
  while (objOpen < routeStmt.text.length && /\s/.test(routeStmt.text[objOpen] ?? "")) objOpen++;
  if (routeStmt.text[objOpen] !== "{") return null;
  const objClose = findMatching(routeStmt.text, objOpen, "{", "}");
  if (objClose === -1) return null;

  const props = parseObjectProps(routeStmt.text, objOpen, objClose);
  const toSplit = props.filter((p) => SPLIT_ROUTE_PROPS.has(p.key));
  if (!toSplit.some((p) => p.key === "component")) return null;

  const implPath = filePath.replace(/\.tsx$/, ".__route_impl.tsx");
  const loaderExpr = `() => __trackRouteLoad(import(${JSON.stringify(implPath)}))`;

  let rewrittenRoute = routeStmt.text;
  let usesLazyComp = false;
  let usesLazyFn = false;
  for (const prop of [...toSplit].sort((a, b) => b.start - a.start)) {
    let replacement: string;
    if (prop.key === "loader") {
      usesLazyFn = true;
      replacement = `loader: __lazyFn(${loaderExpr}, "__loader")`;
    } else {
      usesLazyComp = true;
      replacement = `${prop.key}: __lazyRouteComponent(${loaderExpr}, "__${prop.key}")`;
    }
    rewrittenRoute = rewrittenRoute.slice(0, prop.start) + replacement + rewrittenRoute.slice(prop.end);
  }

  const keptDecls = new Set<TopStmt>();
  const usedIds = collectIdentifiers(rewrittenRoute);
  let changed = true;
  while (changed) {
    changed = false;
    for (const stmt of stmts) {
      if (stmt.kind === "decl" && !keptDecls.has(stmt)) {
        if (stmt.exported || stmt.names.some((n) => usedIds.has(n))) {
          keptDecls.add(stmt);
          for (const id of collectIdentifiers(stmt.text)) usedIds.add(id);
          changed = true;
        }
      }
    }
  }

  const stubParts: string[] = [];
  const routerHelpers: string[] = [];
  if (usesLazyComp) routerHelpers.push("lazyRouteComponent as __lazyRouteComponent");
  if (usesLazyFn) routerHelpers.push("lazyFn as __lazyFn");
  stubParts.push(`import { ${routerHelpers.join(", ")} } from "@tanstack/react-router";`);
  stubParts.push(
    "const __trackRouteLoad = <T,>(p: Promise<T>): Promise<T> => (globalThis as { __dougTrackRouteLoad?: <U>(x: Promise<U>) => Promise<U> }).__dougTrackRouteLoad?.(p) ?? p;",
  );

  for (const stmt of stmts) {
    if (stmt.kind === "import") {
      const kept = filterImport(stmt.text, usedIds);
      if (kept) stubParts.push(kept);
    } else if (stmt.kind === "type") {
      stubParts.push(stmt.text);
    } else if (stmt.kind === "route") {
      stubParts.push(rewrittenRoute);
    } else if (stmt.kind === "decl" && keptDecls.has(stmt)) {
      stubParts.push(stmt.text);
    } else if (stmt.kind === "other") {
      stubParts.push(stmt.text);
    }
  }

  const optionsObjText = routeStmt.text.slice(objOpen, objClose + 1);
  const exportsList = toSplit.map((p) => `export const __${p.key} = __routeImpl.${p.key};`).join("\n");
  const implReplacement = `import { Route } from ${JSON.stringify(filePath)};\nconst __routeImpl = (${optionsObjText});\n${exportsList}`;
  const impl = src.slice(0, routeStmt.start) + implReplacement + src.slice(routeStmt.end);

  return { stub: stubParts.join("\n"), impl, implPath };
}

function registerRouteSplitPlugin() {
  if (routeSplitRegistered) return;
  routeSplitRegistered = true;
  (globalThis as { __dougTrackRouteLoad?: <T>(p: Promise<T>) => Promise<T> }).__dougTrackRouteLoad = <T,>(
    p: Promise<T>,
  ): Promise<T> => {
    pendingRouteLoads.add(p);
    void p.finally(() => pendingRouteLoads.delete(p));
    return p;
  };
  plugin({
    name: "web-test-route-split",
    setup(build) {
      build.onResolve({ filter: /\.__route_impl\.tsx$/ }, (args) => ({
        path: args.path,
        namespace: "file",
      }));
      build.onLoad({ filter: /\.__route_impl\.tsx$/ }, (args) => {
        let contents = routeImplSources.get(args.path);
        if (contents === undefined) {
          const origPath = args.path.replace(/\.__route_impl\.tsx$/, ".tsx");
          const src = readFileSync(origPath, "utf8");
          contents = splitRouteFile(origPath, src)?.impl ?? src;
        }
        return { contents, loader: "tsx" };
      });
      build.onLoad({ filter: /[\\/]apps[\\/]web[\\/]src[\\/]routes[\\/][^\\/]+\.tsx$/ }, (args) => {
        const base = args.path.slice(Math.max(args.path.lastIndexOf("/"), args.path.lastIndexOf("\\")) + 1);
        if (base === "__root.tsx" || base === "org.$orgId.tsx" || base.endsWith(".__route_impl.tsx")) {
          return { contents: readFileSync(args.path, "utf8"), loader: "tsx" };
        }
        const src = readFileSync(args.path, "utf8");
        const split = splitRouteFile(args.path, src);
        if (!split) return { contents: src, loader: "tsx" };
        routeImplSources.set(split.implPath, split.impl);
        return { contents: split.stub, loader: "tsx" };
      });
    },
  });
}

async function loadRouteTree() {
  if (!routeTreePromise) {
    registerRouteSplitPlugin();
    routeTreePromise = import("@/routeTree.gen").then((m) => m.routeTree);
  }
  return routeTreePromise;
}

/** Routes `/api/live` sockets lazily to `fakeLiveOf.get(api)` so non-live tests never construct FakeLiveServer or Yjs. */
function makeSockets(api: ApiClient) {
  const base = fakeSockets();
  const factory: SocketFactory = (url) => {
    const path = /^[a-z]+:\/\/[^/?#]*([^?#]*)/i.exec(url)?.[1] ?? url.split("?")[0] ?? "";
    if (path === "/api/live") {
      const live = fakeLiveOf.get(api);
      if (live) return live.server.socketFactory(base.factory)(url);
    }
    return base.factory(url);
  };
  return { ...base, factory };
}

// Screen tests check end states: with reduced motion, streamed text shows whole at once and scrolls
// jump instead of gliding. The reveal pace itself is unit-tested in `chat-motion.test.ts`. It stays for the rest of
// the process: a file after this one that needs motion says so (agent-cursor.test.tsx).
domWindow().happyDOM.settings.device.prefersReducedMotion = "reduce";

export function makeServices(
  api: ApiClient,
  auth: AuthClient = createFakeAuth().auth,
  createSocket: SocketFactory = fakeSockets().factory,
  onUnauthorized: () => void = () => {},
): AppServices {
  const toasts = createToastStore();
  const i18n = createI18n("pt-BR");
  const queryClient = createQueryClient({
    onUnauthorized,
    onMutationError: (m) => toasts.show(m, "error"),
    describeError: (error) => errorText(i18n.t, error, i18n.language),
  });
  // A query that retries by itself (an invitation that got no answer) does so at once.
  // `gcTime: Infinity` disables React Query's 5-minute setTimeout GC timers; unmount/`afterEach` calls `clear()`.
  queryClient.setDefaultOptions({
    queries: { retry: false, retryDelay: 0, refetchOnWindowFocus: false, gcTime: Number.POSITIVE_INFINITY },
    mutations: { gcTime: Number.POSITIVE_INFINITY },
  });
  activeQueryClients.add(queryClient);
  return { api, auth, queryClient, i18n, toasts, createSocket };
}

/**
 * The sidebar as its rail for the tests around this call, as a person who collapsed it finds it. The stored choice and
 * the module's copy of it are set together: toggling from what is stored alone opened the sidebar again whenever a
 * file before had left the copy collapsed.
 */
export function withCollapsedSidebar() {
  const choose = (collapsed: boolean) => {
    // A top-level `afterAll` runs once the file's DOM is gone, its storage with it.
    if (collapsed) globalThis.localStorage?.setItem(STORAGE_KEYS.sidebarCollapsed, "1");
    else globalThis.localStorage?.removeItem(STORAGE_KEYS.sidebarCollapsed);
    loadSidebarState();
  };
  beforeAll(() => choose(true));
  afterAll(() => choose(false));
}

/** Lets pending promises, lazy route imports, and React updates settle. */
export async function settle(times = 3) {
  for (let i = 0; i < times; i++) {
    while (pendingRouteLoads.size > 0) {
      await act(async () => {
        await Promise.allSettled([...pendingRouteLoads]);
      });
    }
    await act(() => new Promise((r) => setTimeout(r, 0)));
  }
}

/**
 * Waits for what a secret's send led to. The value is sealed first (WebCrypto, off the JS thread), which on a loaded
 * machine outlasts any number of `settle` ticks.
 */
export const afterSealing = (check: () => void) => waitFor(check, { timeout: 10_000 });

export const screen = () => within(document.body);

/** A conversation header's search field, opened from its icon when it is still closed. */
export function headerSearchBox(header = shown(".channel__header") as HTMLElement) {
  const field = () => within(header).queryByRole("combobox", { name: "Buscar" }) as HTMLInputElement | null;
  if (!field()) fireEvent.click(within(header).getByRole("button", { name: "Buscar" }));
  return field() as HTMLInputElement;
}

/**
 * The app in another language, as a person's pick shows it, the page's `lang` too: CI's geometry capture keeps a
 * screen per language, so a test's worst case in German or Japanese is measured there.
 */
export async function showIn(services: { i18n: AppServices["i18n"] }, lang: LocaleCode) {
  await act(async () => setLocale(lang, services.i18n));
  await settle(4);
  // Only words changed, which the capture doesn't watch for: it saves the screen in this language now.
  (globalThis as { geometrySnapshot?: () => void }).geometrySnapshot?.();
}

/**
 * Elements matching `selector` report the given visibility once observed, as a browser's IntersectionObserver says (happy-dom's
 * never answers): what streams only while on screen, like the browser card in the conversation, streams. Returns
 * the undo.
 */
export function onScreen(selector: string, isIntersecting = true) {
  const native = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class {
    answer: IntersectionObserverCallback;
    constructor(answer: IntersectionObserverCallback) {
      this.answer = answer;
    }
    observe(target: Element) {
      if (target.matches(selector))
        this.answer([{ isIntersecting, target } as IntersectionObserverEntry], this as never);
    }
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
  return () => {
    globalThis.IntersectionObserver = native;
  };
}

/**
 * A dialog that closes stays on screen until `endExit`, as a browser keeps it through its exit animation (Radix waits
 * for one): what it shows while it closes can be checked. The next app rendered starts without it.
 */
export function exitsLast() {
  const sheet = document.createElement("style");
  sheet.dataset.exitsLast = "";
  sheet.textContent = '.ac-dialog[data-state="closed"] { animation-name: dialog-out; }';
  document.head.append(sheet);
}

/** Ends the exit of a dialog that `exitsLast` keeps on screen. */
export const endExit = (dialog: Element) =>
  act(async () => void fireEvent.animationEnd(dialog, { animationName: "dialog-out" }));

const forgetExits = () => {
  for (const sheet of document.querySelectorAll("style[data-exits-last]")) sheet.remove();
};

/**
 * Renders one page inside the app providers and a minimal router (for
 * `<Link>`), optionally inside an organization (sidebar context + realtime).
 */
export async function renderPage(
  node: ReactNode,
  options: {
    api: ApiClient;
    auth?: AuthClient;
    org?: boolean;
    createSocket?: SocketFactory;
    path?: string;
  },
) {
  forgetExits();
  // A live file's socket reaches the fake API's live server (ADR 0196); the rest are the test's to drive.
  const sockets = makeSockets(options.api);
  const createSocket = options.createSocket ?? sockets.factory;
  const services = makeServices(options.api, options.auth, createSocket);
  const me = await options.api.account.me();
  const content =
    options.org && me?.organizations[0] ? (
      <OrgProvider org={me.organizations[0]} me={me}>
        <RealtimeProvider orgId={me.organizations[0].id} createSocket={createSocket}>
          {node}
        </RealtimeProvider>
      </OrgProvider>
    ) : (
      node
    );
  const root = createRootRouteWithContext<RouterContext>()({ component: Outlet });
  const page = createRoute({ getParentRoute: () => root, path: "$", component: () => content });
  const router = createRouter({
    routeTree: root.addChildren([page]),
    history: createMemoryHistory({ initialEntries: [options.path ?? "/page"] }),
    context: { queryClient: services.queryClient, api: options.api },
  });
  activeRouters.add(router);
  const result = render(
    <AppProviders services={services}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  const rawUnmount = result.unmount;
  const unmount = () => {
    rawUnmount();
    services.queryClient.clear();
    activeQueryClients.delete(services.queryClient);
    router.clearCache();
    activeRouters.delete(router);
  };
  await settle();
  return { ...result, unmount, services, router, sockets };
}

/**
 * A moment of the Doug still on screen (a workspace made, signing out) goes with its app, as closing the page ends it:
 * the state is the process's, and its curtain (a `status` over everything) would open on the next test file's screens.
 */
function EndsMomentsWithTheApp() {
  useEffect(
    () => () => {
      if (dougMomentNow()) endDougMoment();
    },
    [],
  );
  return null;
}

/**
 * Renders the real app routes (route guards, redirects) at `path`. `strict`: inside StrictMode, as development runs
 * the app (every effect twice on mounting).
 */
export async function renderApp(
  path: string,
  options: {
    api: ApiClient;
    auth?: AuthClient;
    createSocket?: SocketFactory;
    strict?: boolean;
    /** A reload of the same browser: keep what this browser wrote down (unsent composer text). */
    reload?: boolean;
    /**
     * A channel's members column starts closed since the redesign (docs/adr/doug-0055-redesign-vidro.md). The tests
     * written for the column open it as its person once had; `freshColumns` starts as one who never chose.
     */
    freshColumns?: boolean;
  },
) {
  const columnKey = `${STORAGE_KEYS.membersColumn}.u-walter.${ORG_ID}`;
  if (!options.freshColumns && localStorage.getItem(columnKey) === null) localStorage.setItem(columnKey, "1");
  // Unsent composer text lives in localStorage, a flow's way back in sessionStorage: an app starts like a fresh
  // browser unless the test reloads one.
  if (!options.reload) {
    forgetComposerDrafts();
    sessionStore.remove(STORAGE_KEYS.flowReturn);
  }
  // Each app starts in its own language (pt-BR), whatever page language a test before it showed (`showIn`).
  document.documentElement.lang = "";
  // And with the sidebar as a page load finds it (the stored choice), not as the last app in this process left it.
  loadSidebarState();
  loadSidebarWidths();
  loadPaneWidth();
  forgetExits();
  const sockets = makeSockets(options.api);
  // An ended session is answered as the app answers it (`main.tsx`).
  const services: AppServices = makeServices(options.api, options.auth, options.createSocket ?? sockets.factory, () =>
    backToSignIn({ router, ...services }),
  );
  const router = createRouter({
    routeTree: await loadRouteTree(),
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient: services.queryClient, api: options.api },
  });
  activeRouters.add(router);
  const app = (
    <AppProviders services={services}>
      <RouterProvider router={router} />
    </AppProviders>
  );
  const result = render(
    <>
      <EndsMomentsWithTheApp />
      {options.strict ? <StrictMode>{app}</StrictMode> : app}
    </>,
  );
  const rawUnmount = result.unmount;
  const unmount = () => {
    rawUnmount();
    services.queryClient.clear();
    activeQueryClients.delete(services.queryClient);
    router.clearCache();
    activeRouters.delete(router);
  };
  await settle(6);
  return { ...result, unmount, services, router, sockets };
}

/** The "…" of a message's bar, opened: where an agent reply's Útil, Não ajudou and Corrigir resposta are. */
export async function openMoreMenu(bar: HTMLElement) {
  const trigger = within(bar).getByRole("button", { name: "Mais ações da mensagem" });
  trigger.focus();
  await act(async () => {
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter" });
  });
  await act(() => new Promise((r) => setTimeout(r, 0)));
  return within(document.body).getByRole("menu");
}
