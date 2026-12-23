import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The router keeps its table of routes between navigations (patches/expo-router@*.patch,
 * docs/adr/doug-0154-mobile-chat-fast-scroll.md, addendum of 2026-12-22). Built again on every tap, it was most of the
 * wait before the next screen.
 */
const router = dirname(require.resolve("expo-router/package.json"));
const source = readFileSync(join(router, "build/fork/getStateFromPath.js"), "utf8");

describe("the router's table of routes", () => {
  test("is kept by its options and by where the person is", () => {
    expect(source).toContain("keptConfigResources.get(options)");
    expect(source).toContain("kept.byPlace.get(place)");
    expect(source).not.toContain("Recompute every time");
  });
});
