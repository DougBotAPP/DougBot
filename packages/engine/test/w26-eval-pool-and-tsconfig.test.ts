import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mapPool, parseConcurrencyArg } from "../eval/pool";

const ENGINE_ROOT = resolve(import.meta.dir, "..");

describe("Wave 26 eval concurrency pool & tsconfig split", () => {
  test("mapPool preserves deterministic order while capping in-flight concurrency and accelerating I/O-bound evals", async () => {
    const items = Array.from({ length: 24 }, (_, i) => i);
    let inFlight = 0;
    let maxInFlight = 0;

    const started = performance.now();
    const out = await mapPool(items, 8, async (item, index) => {
      expect(index).toBe(item);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Reverse jitter so later items finish earlier, proving output order is preserved.
      await Bun.sleep(15 + ((23 - item) % 5) * 3);
      inFlight--;
      return item * 10;
    });
    const elapsedMs = performance.now() - started;

    expect(out).toEqual(items.map((i) => i * 10));
    expect(maxInFlight).toBe(8);
    // 24 items × ~21 ms serial would take ~500 ms; with concurrency 8 it finishes well under 220 ms.
    expect(elapsedMs).toBeLessThan(220);
  });

  test("mapPool handles empty inputs, concurrency=1, concurrency>items, and error propagation", async () => {
    expect(await mapPool([], 4, async () => 1)).toEqual([]);
    expect(await mapPool([1, 2, 3], 1, async (n) => n + 1)).toEqual([2, 3, 4]);
    expect(await mapPool([1, 2], 10, async (n) => n * 2)).toEqual([2, 4]);
    await expect(
      mapPool([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      }),
    ).rejects.toThrow("boom");
  });

  test("parseConcurrencyArg parses CLI flags and clamps invalid values", () => {
    expect(parseConcurrencyArg(["bun", "eval.ts", "--concurrency", "6"], 2)).toBe(6);
    expect(parseConcurrencyArg(["bun", "eval.ts", "--concurrency", "0"], 4)).toBe(4);
    expect(parseConcurrencyArg(["bun", "eval.ts", "--concurrency", "abc"], 3)).toBe(3);
  });

  test("packages/engine/tsconfig.json excludes unimported standalone eval scripts while tsconfig.eval.json preserves full eval typechecking", () => {
    const mainCfg = JSON.parse(readFileSync(resolve(ENGINE_ROOT, "tsconfig.json"), "utf8")) as {
      include: string[];
    };
    const evalCfg = JSON.parse(readFileSync(resolve(ENGINE_ROOT, "tsconfig.eval.json"), "utf8")) as {
      extends: string;
      include: string[];
    };
    const pkg = JSON.parse(readFileSync(resolve(ENGINE_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(mainCfg.include).not.toContain("eval");
    expect(evalCfg.extends).toBe("./tsconfig.json");
    expect(evalCfg.include).toContain("eval");
    expect(pkg.scripts["typecheck:eval"]).toBe("tsc -p tsconfig.eval.json");
  });
});
