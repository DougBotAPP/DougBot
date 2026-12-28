import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

/** What the grouping asks of the bundler: the modules one imports as it loads (never on demand). */
interface Graph {
  getModuleInfo(id: string): {
    importedIds: readonly string[];
    dynamicImporters?: readonly string[];
    exports?: readonly string[] | null;
    code?: string | null;
  } | null;
}

/** What each file of the first screen holds, by where it starts: what every page needs first, the conversation last. */
const FILES = [
  { name: "shell", starts: ["routes/org.$orgId.tsx?tsr-split=component"] },
  { name: "sidebar", starts: ["components/lab/LabShell.tsx"] },
  {
    name: "chat",
    starts: [
      "routes/org.$orgId.c.$channelId.tsx?tsr-split=component",
      "routes/org.$orgId.dm.agent.$agentId.tsx?tsr-split=component",
      "pages/ChannelPage.tsx",
      "pages/DmPage.tsx",
    ],
  },
] as const;
/** The routes of who is signed in. Every other one is open to visitors, who download nothing of the conversation. */
const SIGNED_IN = /^(?:org\.\$orgId|central|local-app|owner|reportabug|dev\.)/;

/** The routes that draw a conversation, a thread's and DEV's included: they need nearly all of it. */
const CONVERSATION = /^org\.\$orgId\.(?:c|dm|dev|threads)\./;
/** The home's pages, which its route opens by `lazy`. */
const HOMES = ["pages/LabHome.tsx", "pages/HomePage.tsx"];

/**
 * Left where they are: a route's own split file (the entry its preload is listed by, vite-route-preload.ts), the
 * stylesheets (vite-split-css.ts), the bundler's helpers, and the languages, each a file of its own.
 */
const APART = /^\0|tsr-split=|\.css(?:\?|$)|[\\/]packages[\\/]i18n[\\/]/;
/** Shared UI kit modules coalesced into `ui-shared` (never importing app/client modules). */
const UI_MODULE = /[\\/]packages[\\/](?:ui|tokens)[\\/]src[\\/].*\.[jt]sx?$/;
/** Dedicated UI chunks in `vite.config.ts` (`faces`, `pixels`, `live-avatar`) whose own deps must never enter `ui-shared`. */
const DEDICATED_UI =
  /packages[\\/]ui[\\/]src[\\/](?:components[\\/](?:BotVivo|avatar-motion|BotPortrait|BotFace|bot-budget|canvas-kit|Spinner|PixelSpinner|PixelSky)|brand[\\/](?:bot-kit|dougbot-avatares|bot-budget|bot-still|bot-figures\.gen|dougbot-avatar|dougbot-time)|sky[\\/](?:engine|math|dither)|hooks[\\/](?:useFaceWidth|useDocumentFundo))\.(?:[jt]sx?)$/;
/** Shared workspace/client modules coalesced into `workspace-shared` / `app-shared`. */
const WORKSPACE_MODULE = /[\\/](?:apps[\\/]web|packages[\\/]client)[\\/]src[\\/].*\.[jt]sx?$/;

/** A small helper with no dependencies beyond React can be shared without bringing in a page's other imports. */
function smallHelper(graph: Graph, id: string) {
  if (!/\.tsx?$/.test(id)) return false;
  const info = graph.getModuleInfo(id);
  return (
    info?.code != null &&
    info.code.length <= 4096 &&
    info.importedIds.every((dep) => /node_modules[\\/](?:react|react-i18next)[\\/]/.test(dep))
  );
}

/** Package barrel files whose `importedIds` include every re-export; walk only the symbols a caller imports. */
const BARREL = /[\\/]packages[\\/](?:ui|client|tokens)[\\/]src[\\/]index\.ts$/;
const BARREL_SPEC_RE = /import\s*\{([^}]+)\}\s*from\s*["']@dougbot\/(ui|client|tokens)["']/g;
const BARREL_STAR_RE = /import\s+\*\s+as\s+\w+\s+from\s*["']@dougbot\/(ui|client|tokens)["']/g;

/** Maps barrel package name (`ui`/`client`/`tokens`) to the named symbols `code` imports, or `null` for namespace imports. */
function barrelImportsOf(code: string): Map<string, Set<string> | null> {
  const out = new Map<string, Set<string> | null>();
  BARREL_STAR_RE.lastIndex = 0;
  for (let m = BARREL_STAR_RE.exec(code); m !== null; m = BARREL_STAR_RE.exec(code)) {
    const pkg = m[1];
    if (pkg) out.set(pkg, null);
  }
  BARREL_SPEC_RE.lastIndex = 0;
  for (let m = BARREL_SPEC_RE.exec(code); m !== null; m = BARREL_SPEC_RE.exec(code)) {
    const specs = m[1];
    const pkg = m[2];
    if (!specs || !pkg) continue;
    if (out.get(pkg) === null) continue;
    let names = out.get(pkg);
    if (!names) {
      names = new Set<string>();
      out.set(pkg, names);
    }
    for (const part of specs.split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "");
      if (!cleaned) continue;
      const orig = cleaned.split(/\s+as\s+/)[0]?.trim();
      if (orig) names.add(orig);
    }
  }
  return out;
}

/** The module and everything it imports as it loads, narrowing package barrels to the symbols actually imported. */
function closure(graph: Graph, roots: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const barrelSymbols = new Map<string, Set<string>>();
  const barrelAll = new Set<string>();
  const next = [...roots];
  const barrelExportIndex = new Map<string, Map<string, string[]>>();

  const indexBarrel = (barrelId: string, deps: readonly string[]) => {
    let idx = barrelExportIndex.get(barrelId);
    if (idx) return idx;
    idx = new Map<string, string[]>();
    const add = (sym: string, target: string) => {
      let list = idx?.get(sym);
      if (!list) {
        list = [];
        idx?.set(sym, list);
      }
      if (!list.includes(target)) list.push(target);
    };
    const visited = new Set<string>([barrelId]);
    const walkExportStar = (target: string, rootDep: string) => {
      if (visited.has(target)) return;
      visited.add(target);
      const tInfo = graph.getModuleInfo(target);
      if (!tInfo) return;
      for (const exp of tInfo.exports ?? []) {
        add(exp, rootDep);
        if (target !== rootDep) add(exp, target);
      }
      if (tInfo.code && /\bexport\s*\*\s*from\b/.test(tInfo.code)) {
        for (const sub of tInfo.importedIds) walkExportStar(sub, rootDep);
      }
    };
    for (const dep of deps) walkExportStar(dep, dep);
    // Also index renamed re-exports (`export { default as Foo } from "./bar"`).
    const barrelCode = graph.getModuleInfo(barrelId)?.code;
    if (barrelCode) {
      for (const m of barrelCode.matchAll(/export\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
        const exportsPart = m[1];
        const fromPart = m[2];
        if (!exportsPart || !fromPart) continue;
        const spec = fromPart.replace(/^\.\//, "").replace(/\.[jt]sx?$/, "");
        const target = deps.find((d) =>
          d
            .replaceAll("\\", "/")
            .replace(/\.[jt]sx?$/, "")
            .endsWith(`/${spec}`),
        );
        if (!target) continue;
        for (const part of exportsPart.split(",")) {
          const alias = /\bas\s+(\w+)/.exec(part)?.[1];
          if (alias) add(alias, target);
        }
      }
    }
    barrelExportIndex.set(barrelId, idx);
    return idx;
  };

  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    if (seen.has(id)) continue;
    const info = graph.getModuleInfo(id);
    if (!info) continue;
    seen.add(id);
    const barrels = info.code ? barrelImportsOf(info.code) : null;
    for (const dep of info.importedIds) {
      const barrelMatch = BARREL.exec(dep);
      if (!barrelMatch || !barrels) {
        next.push(dep);
        continue;
      }
      const pkg = /[\\/]packages[\\/](ui|client|tokens)[\\/]/.exec(dep)?.[1];
      const barrelInfo = graph.getModuleInfo(dep);
      if (!pkg || !barrelInfo) {
        next.push(dep);
        continue;
      }
      const wanted = barrels.get(pkg);
      if (wanted === undefined || wanted === null) {
        // Namespace import or re-export: walk the whole barrel.
        if (!barrelAll.has(dep)) {
          barrelAll.add(dep);
          next.push(dep);
        }
        continue;
      }
      seen.add(dep);
      const idx = indexBarrel(dep, barrelInfo.importedIds);
      let tracked = barrelSymbols.get(dep);
      if (!tracked) {
        tracked = new Set<string>();
        barrelSymbols.set(dep, tracked);
      }
      for (const sym of wanted) {
        if (tracked.has(sym)) continue;
        tracked.add(sym);
        const providers = idx.get(sym);
        if (providers) next.push(...providers);
      }
    }
  }
  return seen;
}

/**
 * What only signed-in pages import of the first screen, in three files instead of some 200
 * (docs/adr/doug-0223-quiet-at-rest.md): small shared files were found one import after another, and each one costs the
 * browser a request even from its own cache. Keep shared imports out of those three files. Tiny helpers can be
 * grouped separately, with the ones visitors also use in their own file so no visitor pulls in the conversation.
 *
 * Each file imports only the ones before it, the first load and the visitors' part, never one that imports it back: two
 * files that import each other are read halfway and stop the page. That is why they come before the smaller groups.
 */
export function firstScreenChunks(src: string) {
  // Read once: the bundler asks module by module, with the whole graph known from the first.
  let places: Map<string, string> | null = null;
  const read = (graph: Graph) => {
    const routes = readdirSync(join(src, "routes")).filter(
      (file) => file.endsWith(".tsx") && file !== "dev.gallery.tsx",
    );
    const importedBy = (which: (file: string) => boolean, pages: readonly string[] = []) =>
      closure(graph, [
        ...routes.filter(which).map((file) => `${join(src, "routes", file)}?tsr-split=component`),
        ...pages.map((page) => join(src, page)),
      ]);
    // A login needs only a few of the shared helpers. Keep those independent so it skips the rest.
    const auth = importedBy((file) => file === "login.tsx" || file === "signup.tsx");
    const visitors = importedBy((file) => !SIGNED_IN.test(file));
    const otherPages = importedBy((file) => !CONVERSATION.test(file), HOMES);
    const fileSets = FILES.map(({ name, starts }) => ({
      name,
      ids: closure(
        graph,
        starts.map((start) => join(src, start)),
      ),
    }));
    const dedicatedUiRoots: string[] = [];
    const keptSeparateRoots: string[] = [];
    for (const { ids } of fileSets) {
      for (const id of ids) {
        if (DEDICATED_UI.test(id)) dedicatedUiRoots.push(id);
        // Keep `errors.ts` (dynamically imported by `main.tsx` and `/login`) out of `app-shared`.
        if (/[\\/]packages[\\/]client[\\/]src[\\/]lib[\\/]errors\.ts$/.test(id)) keptSeparateRoots.push(id);
      }
    }
    // Downward-closed exclusion sets guarantee dedicated/lazy entry chunks can never import back into shared buckets.
    const dedicatedUiDeps = closure(graph, dedicatedUiRoots);
    const keptSeparateDeps = closure(graph, keptSeparateRoots);
    const found = new Map<string, string>();
    for (const { name, ids } of fileSets)
      for (const id of ids) {
        if (found.has(id) || APART.test(id)) continue;
        if (name === "chat" && !auth.has(id) && (visitors.has(id) || otherPages.has(id)) && smallHelper(graph, id))
          found.set(id, visitors.has(id) ? "app-helpers" : "chat-helpers");
        else if (!auth.has(id) && !dedicatedUiDeps.has(id) && !keptSeparateDeps.has(id) && UI_MODULE.test(id))
          found.set(id, "ui-shared");
        else if (!visitors.has(id) && (name !== "chat" || !otherPages.has(id))) found.set(id, name);
        else if (
          !visitors.has(id) &&
          name === "chat" &&
          otherPages.has(id) &&
          !keptSeparateDeps.has(id) &&
          WORKSPACE_MODULE.test(id)
        )
          found.set(id, "workspace-shared");
        else if (visitors.has(id) && !auth.has(id) && !keptSeparateDeps.has(id) && WORKSPACE_MODULE.test(id))
          found.set(id, "app-shared");
      }
    return found;
  };
  return {
    debugName: "first-screen",
    name: (id: string, graph: Graph) => {
      places ??= read(graph);
      return places.get(id) ?? null;
    },
    includeDependenciesRecursively: false,
    priority: 14,
  };
}

interface Chunk {
  name: string;
  imports: readonly string[];
}

/** The first of `names`' files that reaches itself through its imports, as the path back to it, or null. */
export function importLoop(chunks: ReadonlyMap<string, Chunk>, names: readonly string[]): string[] | null {
  for (const [start, chunk] of chunks) {
    if (!names.includes(chunk.name)) continue;
    const from = new Map<string, string>();
    const next = [start];
    for (let file = next.pop(); file !== undefined; file = next.pop())
      for (const dep of chunks.get(file)?.imports ?? []) {
        if (dep === start) {
          const path = [start];
          for (let at: string | undefined = file; at && at !== start; at = from.get(at)) path.unshift(at);
          return [start, ...path];
        }
        if (from.has(dep)) continue;
        from.set(dep, file);
        next.push(dep);
      }
  }
  return null;
}

/** Stops a build whose first screen would not open: one of its files imports another that imports it back. */
export function firstScreenOpens(): Plugin {
  return {
    name: "dougbot:first-screen-opens",
    apply: "build",
    generateBundle(_options, bundle) {
      const chunks = new Map<string, Chunk>();
      for (const out of Object.values(bundle)) if (out.type === "chunk") chunks.set(out.fileName, out);
      const loop = importLoop(chunks, [
        ...FILES.map((file) => file.name),
        "ui-shared",
        "workspace-shared",
        "app-shared",
        "faces",
        "pixels",
        "app-helpers",
        "chat-helpers",
        "live-avatar",
      ]);
      if (loop) this.error(`These files import each other, and the page would stop as it loads: ${loop.join(" → ")}`);
    },
  };
}
