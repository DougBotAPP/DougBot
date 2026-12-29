import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { APP_LIBRARY_FILES } from "@dougbot/client/lib/local-app-libs";
import chartGlobalPath from "../../node_modules/chart.js/dist/chart.umd.min.js" with { type: "file" };
import threeCorePath from "../../node_modules/three/build/three.core.js" with { type: "file" };
import threeModulePath from "../../node_modules/three/build/three.module.js" with { type: "file" };
import { matchesIfNoneMatch } from "../http/etag";
import { pickEncoding } from "../http/static-assets";

/** Resolve a Bun file-import path against `import.meta.dir` (absolute in direct/compile runs, relative after `bun build --outdir`). */
const readEmbedded = (filePath: string) => readFileSync(resolve(import.meta.dir, filePath), "utf8");

/**
 * The apps' libraries (docs/adr/doug-0191-published-apps.md): the installed packages' own files, embedded as assets so
 * every build has them (including single-file compiles) without decoding megabytes into V8/JSC heap at boot. An app's
 * page runs at an opaque origin, so reading them takes CORS, and they hold nothing: any origin may.
 */
const FILES: Record<string, () => string> = {
  [APP_LIBRARY_FILES.threeGlobal]: () => threeFiles().global,
  [APP_LIBRARY_FILES.threeModule]: () => threeFiles().module,
  [APP_LIBRARY_FILES.chartGlobal]: () =>
    readEmbedded(chartGlobalPath).replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n"),
  // The package's ES module is split over files and imports a second package: the global one already holds it all.
  [APP_LIBRARY_FILES.chartModule]: () =>
    "const Chart = globalThis.Chart;\nexport default Chart;\nexport { Chart };\nexport const { registerables, defaults } = Chart;\n",
};

let cachedThreeFiles: { global: string; module: string } | null = null;

/**
 * Three.js comes as two ES modules and no script that sets a global, which is what an app's plain `<script>` needs. The
 * two files as they are, each in a function of its own, with their `import` and `export` lines said as objects.
 */
export function threeFiles(core?: string, module?: string): { global: string; module: string } {
  const isDefault = core === undefined && module === undefined;
  if (isDefault && cachedThreeFiles) return cachedThreeFiles;
  const coreText = core ?? readEmbedded(threeCorePath);
  const moduleText = module ?? readEmbedded(threeModulePath);
  const names = (list: string) => list.split(",").map((name) => name.trim());
  // No line renames anything; one that did, or a third import, would be a package this wasn't written for.
  const parts = (text: string) => {
    const exported: string[] = [];
    const imported: string[] = [];
    const body = text.replace(
      /^(import|export) \{([\w\s,$]+)\}(?: from '\.\/three\.core\.js')?;$/gm,
      (_, verb: string, list: string) => {
        (verb === "import" ? imported : exported).push(...names(list));
        return "";
      },
    );
    if (exported.length === 0 || /^(?:import|export)\b/m.test(body)) throw new Error("three's files changed shape");
    return { body, exported, imported };
  };
  const [a, b] = [parts(coreText), parts(moduleText)];
  // What the package gives is what its second file exports: its own, and most of the first's, which has more.
  const first = new Set(a.exported);
  const given = b.exported.map((name) => (first.has(name) ? `${name}: core.${name}` : name));
  const result = {
    global: `globalThis.THREE = (() => {
"use strict";
const core = (() => {
${a.body}
return { ${a.exported.join(", ")} };
})();
const { ${b.imported.join(", ")} } = core;
${b.body}
return { ${given.join(", ")} };
})();
`,
    module: `const THREE = globalThis.THREE;\nexport const { ${b.exported.join(", ")} } = THREE;\n`,
  };
  if (isDefault) cachedThreeFiles = result;
  return result;
}

export const APP_LIB_PATH = "/_doug/lib";

const HEADERS = {
  "content-type": "application/javascript; charset=utf-8",
  "cache-control": "public, max-age=31536000, immutable",
  "access-control-allow-origin": "*",
  "cross-origin-resource-policy": "cross-origin",
  "x-content-type-options": "nosniff",
  vary: "accept-encoding",
};
const LIB_ENCODINGS = ["zstd", "gzip"] as const;

/** Each made when first asked for and kept: most servers never serve the larger one. */
const texts = new Map<string, string>();
const hashes = new Map<string, string>();
const gzipped = new Map<string, Uint8Array<ArrayBuffer>>();
const zstdCompressed = new Map<string, Uint8Array<ArrayBuffer>>();

function textAndHashOf(name: string, make: () => string) {
  let text = texts.get(name);
  let hash = hashes.get(name);
  if (text === undefined || hash === undefined) {
    text = make();
    hash = new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
    texts.set(name, text);
    hashes.set(name, hash);
  }
  return { text, hash };
}

/** The library file at `name` (what follows `/_doug/lib/`), or null: there is no other. */
export function appLibrary(name: string, acceptEncoding: string | null, ifNoneMatch?: string | null): Response | null {
  const make = Object.hasOwn(FILES, name) ? FILES[name] : undefined;
  if (!make) return null;
  const { text, hash } = textAndHashOf(name, make);
  const encoding = pickEncoding(acceptEncoding ?? undefined, LIB_ENCODINGS);
  const etag = encoding ? `"${hash}-${encoding}"` : `"${hash}"`;
  const headers = encoding ? { ...HEADERS, etag, "content-encoding": encoding } : { ...HEADERS, etag };
  if (matchesIfNoneMatch(ifNoneMatch, etag)) return new Response(null, { status: 304, headers });
  if (!encoding) return new Response(text, { headers });
  if (encoding === "zstd") {
    let body = zstdCompressed.get(name);
    if (!body) {
      const compressed = Bun.zstdCompressSync(text);
      body = new Uint8Array(compressed.buffer as ArrayBuffer, compressed.byteOffset, compressed.byteLength);
      zstdCompressed.set(name, body);
    }
    return new Response(body, { headers });
  }
  let body = gzipped.get(name);
  if (!body) {
    body = Bun.gzipSync(text);
    gzipped.set(name, body);
  }
  return new Response(body, { headers });
}
