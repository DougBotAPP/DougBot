import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import type { Plugin } from "vite";

const STATIC_LOCALE_MODULE =
  /(?:apps\/desktop\/src\/i18n\/keys\.(?:en|pt-BR)|packages\/i18n\/src\/(?:en|pt-BR)-boot)\.ts$/;
const PURE_OBJECT_EXPORT =
  /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*export\s+const\s+(\w+)\s*=\s*(\{[\s\S]*\})\s*;?\s*$/;

function singleQuotedJsString(text: string): string {
  return `'${text
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "\\'")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")}'`;
}

/**
 * Emits pure static TypeScript locale dictionaries as `JSON.parse('...')` in production builds so V8 skips parsing
 * thousands of object-literal AST nodes while keeping the TypeScript source (`Widen<typeof …>` and translator JSDoc
 * notes) untouched.
 */
function stringifyLocaleModules(): Plugin {
  return {
    name: "dougbot-stringify-locale-modules",
    apply: "build",
    transform(code, id) {
      const normalized = id.split("?")[0]?.replaceAll("\\", "/") ?? "";
      if (!STATIC_LOCALE_MODULE.test(normalized)) return null;
      const match = PURE_OBJECT_EXPORT.exec(code);
      if (!match?.[1] || !match[2]) return null;
      try {
        const value: unknown = runInNewContext(`(${match[2]})`, Object.create(null));
        if (!value || typeof value !== "object") return null;
        return {
          code: `export const ${match[1]} = /* @__PURE__ */ JSON.parse(${singleQuotedJsString(JSON.stringify(value))});\n`,
          map: null,
        };
      } catch {
        return null;
      }
    },
  };
}

/**
 * A sandboxed preload can't load a second file, and rollup puts what several entries share in a chunk the entry then
 * requires. This gives each preload its own copy of what it imports from `electron/shared` (the tables of commands):
 * a module under another query is another module, so nothing is shared and each `.cjs` stands alone.
 */
function ownCopyOfShared(): Plugin {
  return {
    name: "dougbot-own-copy-of-shared",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || !/\/shared\/[\w-]+$/.test(source) || importer.includes("?copy=")) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved || resolved.external) return null;
      const entry = /\/([\w-]+)\.ts$/.exec(importer)?.[1] ?? "preload";
      return `${resolved.id}?copy=${entry}`;
    },
  };
}

/**
 * The desktop app's three builds (ADR 0036): the main process (Node, ESM), the preloads (sandboxed, CommonJS: a
 * sandboxed preload can't load anything of its own, so each is one file with nothing but `electron` required), and the
 * renderer (the app's own pages: the windows' `index.html` and the main window's cover). `bun run dev` serves the same
 * renderer in a normal browser against the fake runner (vite.config.ts); `electron-vite dev` runs the real app.
 */
export default defineConfig({
  main: {
    // The workspace's own packages are bundled in (they ship as source); every other dependency stays a `require`.
    plugins: [
      externalizeDepsPlugin({
        exclude: ["@dougbot/adapters", "@dougbot/cli", "@dougbot/client", "@dougbot/i18n", "@dougbot/ui"],
      }),
    ],
    build: {
      outDir: "out/main",
      target: "node24",
      minify: true,
      rollupOptions: {
        input: { start: resolve("electron/main/start.ts"), index: resolve("electron/main/index.ts") },
        output: { format: "es", entryFileNames: "[name].js", chunkFileNames: "chunks/[name]-[hash].js" },
      },
    },
  },
  preload: {
    // Bundled whole: nothing a sandboxed preload may not load is left as a `require`.
    plugins: [ownCopyOfShared(), externalizeDepsPlugin({ exclude: [] })],
    build: {
      outDir: "out/preload",
      minify: true,
      rollupOptions: {
        input: {
          app: resolve("electron/preload/app.ts"),
          "main-window": resolve("electron/preload/main-window.ts"),
          "local-app-window": resolve("electron/preload/local-app-window.ts"),
          cover: resolve("electron/preload/cover.ts"),
          widget: resolve("electron/preload/widget.ts"),
        },
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: ".",
    base: "./",
    json: { namedExports: false, stringify: true },
    plugins: [react(), stringifyLocaleModules()],
    server: { port: 1420, strictPort: true },
    build: {
      outDir: "out/renderer",
      target: "chrome140",
      minify: true,
      sourcemap: false,
      // The windows' app (index.html) and the main window's cover (cover.html), on its own: small, and it opens
      // without the rest.
      rollupOptions: {
        input: { main: resolve("index.html"), cover: resolve("cover.html"), widget: resolve("widget.html") },
      },
    },
  },
});
