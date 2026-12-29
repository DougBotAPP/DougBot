import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as clientIndex from "../src/index";

const INDEX_PATH = resolve(import.meta.dir, "../src/index.ts");
const SRC_DIR = dirname(INDEX_PATH);

/** Submodules intentionally re-exported with a curated subset rather than every runtime key. */
const PARTIAL_SUBMODULES = new Set(["./whatsapp/send-store"]);

function resolveSubmodule(spec: string): string {
  const base = join(SRC_DIR, spec);
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Could not resolve submodule ${spec}`);
}

describe("@dougbot/client barrel inlineRequires invariants", () => {
  const source = readFileSync(INDEX_PATH, "utf8");

  test("contains zero `export *` statements so Metro inlineRequires emits lazy getters", () => {
    expect(source).not.toMatch(/^\s*export\s+\*\s+from\b/m);
  });

  test("maintains 100% runtime export parity with every full submodule", async () => {
    const specs = [...new Set([...source.matchAll(/^\s*export\s+\{[^}]*\}\s+from\s+"([^"]+)";/gm)].map((m) => m[1]))];
    expect(specs.length).toBeGreaterThanOrEqual(60);

    const indexRecord = clientIndex as Record<string, unknown>;
    const missing: string[] = [];

    for (const spec of specs) {
      if (!spec || PARTIAL_SUBMODULES.has(spec)) continue;
      const mod = (await import(resolveSubmodule(spec))) as Record<string, unknown>;
      for (const key of Object.keys(mod)) {
        if (key === "default") continue;
        if (!(key in indexRecord)) {
          missing.push(`${spec}:${key}`);
        } else {
          expect(indexRecord[key]).toBe(mod[key]);
        }
      }
    }

    expect(missing).toEqual([]);
  });
});
