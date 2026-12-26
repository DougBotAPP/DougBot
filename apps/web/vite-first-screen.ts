import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

/** What the grouping asks of the bundler: the modules one imports as it loads (never on demand). */
interface Graph {
  getModuleInfo(id: string): { importedIds: readonly string[]; code?: string | null } | null;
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

/** The module and everything it imports as it loads. */
function closure(graph: Graph, roots: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const next = [...roots];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    if (seen.has(id)) continue;
    const info = graph.getModuleInfo(id);
    if (!info) continue;
    seen.add(id);
    next.push(...info.importedIds);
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
    const routes = readdirSync(join(src, "routes")).filter((file) => file.endsWith(".tsx"));
    const importedBy = (which: (file: string) => boolean, pages: readonly string[] = []) =>
      closure(graph, [
        ...routes.filter(which).map((file) => `${join(src, "routes", file)}?tsr-split=component`),
        ...pages.map((page) => join(src, page)),
      ]);
    // A login needs only a few of the shared helpers. Keep those independent so it skips the rest.
    const auth = importedBy((file) => file === "login.tsx" || file === "signup.tsx");
    const visitors = importedBy((file) => !SIGNED_IN.test(file));
    const otherPages = importedBy((file) => !CONVERSATION.test(file), HOMES);
    const found = new Map<string, string>();
    for (const { name, starts } of FILES)
      for (const id of closure(
        graph,
        starts.map((start) => join(src, start)),
      )) {
        if (found.has(id) || APART.test(id)) continue;
        if (!visitors.has(id) && (name !== "chat" || !otherPages.has(id))) found.set(id, name);
        else if (name === "chat" && !auth.has(id) && smallHelper(graph, id))
          found.set(id, visitors.has(id) ? "app-helpers" : "chat-helpers");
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
