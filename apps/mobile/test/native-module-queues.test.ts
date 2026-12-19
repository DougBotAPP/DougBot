import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Our Android modules (`modules/*`) compile only on a native build, never in `bun test` or the typecheck: a sync
 * `Function(...)` given `.runOnQueue(...)` broke the APK at Gradle (build 49, the edge picker's module), since only an
 * `AsyncFunction` takes a queue in expo-modules-core.
 */

const MODULES = join(import.meta.dir, "..", "modules");
const kotlin = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? kotlin(path) : path.endsWith(".kt") ? [path] : [];
  });

/** The index just past the brace that closes the one opened at `open`. */
function closing(source: string, open: number) {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return i + 1;
  }
  return source.length;
}

/** Every sync `Function` of a module that asks for a queue, as `file:line`. */
export function syncFunctionsOnQueues(sources: { path: string; text: string }[]) {
  const out: string[] = [];
  for (const { path, text } of sources)
    for (const m of text.matchAll(/(?<![A-Za-z])Function\("[^"]*"\)\s*\{/g)) {
      const end = closing(text, m.index + m[0].length - 1);
      if (/^\s*\.runOnQueue\(/.test(text.slice(end))) out.push(`${path}:${text.slice(0, m.index).split("\n").length}`);
    }
  return out;
}

test("Android modules keep the DougBot namespace in Gradle, Kotlin and Expo", () => {
  for (const name of readdirSync(MODULES)) {
    const dir = join(MODULES, name);
    if (!readdirSync(dir).includes("android")) continue;
    const android = join(dir, "android");
    const namespace = /namespace "([^"]+)"/.exec(readFileSync(join(android, "build.gradle"), "utf8"))?.[1];
    expect(namespace).toStartWith("app.dougbot.");
    const sources = kotlin(join(android, "src/main/java"));
    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) {
      expect(readFileSync(source, "utf8")).toContain(`package ${namespace}`);
    }
    const expo = JSON.parse(readFileSync(join(dir, "expo-module.config.json"), "utf8"));
    for (const module of expo.android.modules) expect(module).toStartWith(`${namespace}.`);
  }
});

describe("native modules' queues", () => {
  test("only an AsyncFunction asks for a queue", () => {
    const sources = kotlin(MODULES).map((path) => ({
      path: relative(MODULES, path),
      text: readFileSync(path, "utf8"),
    }));
    expect(sources.length).toBeGreaterThan(0);
    expect(syncFunctionsOnQueues(sources)).toEqual([]);
  });

  test("the check sees a sync Function with a queue, and lets an AsyncFunction through", () => {
    const sync = 'Function("a") { x: Double ->\n  if (x > 0) { run() }\n}.runOnQueue(Queues.MAIN)';
    const async = 'AsyncFunction("a") { x: Double ->\n  run()\n}.runOnQueue(Queues.MAIN)';
    const plain = 'Function("a") { run() }';
    expect(syncFunctionsOnQueues([{ path: "s.kt", text: sync }])).toEqual(["s.kt:1"]);
    expect(syncFunctionsOnQueues([{ path: "a.kt", text: async }])).toEqual([]);
    expect(syncFunctionsOnQueues([{ path: "p.kt", text: plain }])).toEqual([]);
  });
});
