import { APP_LIBRARY_FILES } from "@dougbot/client/lib/local-app-libs";
import chartGlobal from "../../node_modules/chart.js/dist/chart.umd.min.js" with { type: "text" };
import threeCore from "../../node_modules/three/build/three.core.js" with { type: "text" };
import threeModule from "../../node_modules/three/build/three.module.js" with { type: "text" };

/**
 * The apps' libraries (docs/adr/doug-0191-published-apps.md): the installed packages' own files, carried in the server
 * as text so every build has them, the one with no `node_modules` too. An app's page runs at an opaque origin, so
 * reading them takes CORS, and they hold nothing: any origin may.
 */
const FILES: Record<string, () => string | Promise<string>> = {
  [APP_LIBRARY_FILES.threeGlobal]: () => minifyThreeGlobal(),
  [APP_LIBRARY_FILES.threeModule]: () => threeFiles().module,
  [APP_LIBRARY_FILES.chartGlobal]: () => chartGlobal.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n"),
  // The package's ES module is split over files and imports a second package: the global one already holds it all.
  [APP_LIBRARY_FILES.chartModule]: () =>
    "const Chart = globalThis.Chart;\nexport default Chart;\nexport { Chart };\nexport const { registerables, defaults } = Chart;\n",
};

/**
 * Minifies Three.js's global bundle in memory via `Bun.build` (preserving exact `globalThis.THREE` exports without
 * leaking globals), falling back to `threeFiles().global` if minification fails.
 */
export async function minifyThreeGlobal(
  core = threeCore,
  module = threeModule,
  builder: typeof Bun.build = Bun.build,
): Promise<string> {
  try {
    const built = await builder({
      entrypoints: ["/virtual/three.global.js"],
      files: {
        "/virtual/three.global.js": 'import * as THREE from "./three.module.js"; globalThis.THREE = { ...THREE };',
        "/virtual/three.module.js": module,
        "/virtual/three.core.js": core,
      },
      minify: true,
      target: "browser",
      format: "iife",
    });
    if (built.success && built.outputs[0]) {
      const minified = await built.outputs[0].text();
      if (minified.length > 0) return minified;
    }
  } catch {
    // Fall back to the unminified wrapper if bundling is unavailable or fails.
  }
  return threeFiles(core, module).global;
}

/**
 * Three.js comes as two ES modules and no script that sets a global, which is what an app's plain `<script>` needs. The
 * two files as they are, each in a function of its own, with their `import` and `export` lines said as objects.
 */
export function threeFiles(core = threeCore, module = threeModule): { global: string; module: string } {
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
  const [a, b] = [parts(core), parts(module)];
  // What the package gives is what its second file exports: its own, and most of the first's, which has more.
  const first = new Set(a.exported);
  const given = b.exported.map((name) => (first.has(name) ? `${name}: core.${name}` : name));
  return {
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
/** Each made when first asked for and kept: most servers never serve the larger one. */
const texts = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
const gzipped = new Map<string, Uint8Array<ArrayBuffer>>();

function respond(name: string, text: string, acceptEncoding: string | null): Response {
  if (!/\bgzip\b/.test(acceptEncoding ?? "")) return new Response(text, { headers: HEADERS });
  let body = gzipped.get(name);
  if (!body) {
    body = Bun.gzipSync(text);
    gzipped.set(name, body);
  }
  return new Response(body, { headers: { ...HEADERS, "content-encoding": "gzip" } });
}

/** The library file at `name` (what follows `/_doug/lib/`), or null: there is no other. */
export function appLibrary(name: string, acceptEncoding: string | null): Response | Promise<Response> | null {
  const make = Object.hasOwn(FILES, name) ? FILES[name] : undefined;
  if (!make) return null;
  const cached = texts.get(name);
  if (cached !== undefined) return respond(name, cached, acceptEncoding);
  const inFlight = pending.get(name);
  if (inFlight) return inFlight.then((text) => respond(name, text, acceptEncoding));
  const made = make();
  if (typeof made === "string") {
    texts.set(name, made);
    return respond(name, made, acceptEncoding);
  }
  const promise = made
    .then((text) => {
      texts.set(name, text);
      return text;
    })
    .finally(() => {
      if (pending.get(name) === promise) pending.delete(name);
    });
  pending.set(name, promise);
  return promise.then((text) => respond(name, text, acceptEncoding));
}
