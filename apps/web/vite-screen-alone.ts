import type { Plugin } from "vite";

/**
 * What the small pages may never load: the web app's entry, which throws without `#root` (ADR 0098). On a published
 * app's outer page it would also hand the workspace's code to people with no account (doug-0191).
 */
const APP_ENTRY = /apps[\\/]web[\\/]src[\\/]main\.tsx$/;

/** The agent's screen in the phone app's WebView, and a published app's outer page. */
export const SMALL_PAGES = ["screen.html", "app-shell.html"] as const;
export type SmallPage = (typeof SMALL_PAGES)[number];

type BuiltChunk = {
  type: "chunk";
  fileName: string;
  isEntry: boolean;
  facadeModuleId: string | null;
  imports: string[];
  moduleIds: string[];
};
type BuiltBundle = Record<string, BuiltChunk | { type: "asset"; fileName: string }>;

/**
 * Every module a small page runs at load, through the static imports of its entry chunk, and the chunk each came in.
 * Null when the bundle has no such entry (a build of another page).
 */
export function screenModules(
  bundle: BuiltBundle,
  page: SmallPage = "screen.html",
): { fileName: string; moduleId: string }[] | null {
  const chunks = Object.values(bundle).filter((c): c is BuiltChunk => c.type === "chunk");
  const entry = chunks.find((c) => c.isEntry && c.facadeModuleId?.split(/[\\/]/).pop() === page);
  if (!entry) return null;
  const byName = new Map(chunks.map((c) => [c.fileName, c]));
  const seen = new Set<string>();
  const found: { fileName: string; moduleId: string }[] = [];
  const walk = (chunk: BuiltChunk) => {
    if (seen.has(chunk.fileName)) return;
    seen.add(chunk.fileName);
    for (const moduleId of chunk.moduleIds) found.push({ fileName: chunk.fileName, moduleId });
    for (const name of chunk.imports) {
      const next = byName.get(name);
      if (next) walk(next);
    }
  };
  walk(entry);
  return found;
}

/** The modules of the web app's entry that a small page would run, as "chunk: module" lines; empty when none. */
export function screenPullsApp(bundle: BuiltBundle, page: SmallPage = "screen.html"): string[] {
  return (screenModules(bundle, page) ?? [])
    .filter((m) => APP_ENTRY.test(m.moduleId))
    .map((m) => `${m.fileName}: ${m.moduleId}`);
}

/**
 * Fails the build when a small page (`/screen.html`, ADR 0098, or `/app-shell.html`, doug-0191) would load the web
 * app's entry. A chunk group that pulled it into the app's shared chunk once shipped a page that threw before it
 * defined `window.agentScreen`: the phone never opened the screen and said it couldn't be shown, every time.
 */
export function screenAlone(): Plugin {
  return {
    name: "doug:screen-alone",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const page of SMALL_PAGES) {
        const pulled = screenPullsApp(bundle as unknown as BuiltBundle, page);
        if (pulled.length > 0) {
          this.error(
            `/${page} loads the web app's entry, which throws there (ADR 0098). Keep it out of the chunk groups in vite.config.ts:\n${pulled.join("\n")}`,
          );
        }
      }
    },
  };
}
