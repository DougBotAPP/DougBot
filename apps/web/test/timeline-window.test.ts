import { describe, expect, test } from "bun:test";
import { windowOverflows, windowStart } from "@/chat/timeline-window";

const rows = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);

describe("a long conversation's mounted rows", () => {
  test("open at the end: the last `limit` rows", () => {
    expect(windowStart({ keys: rows(50), limit: 20, kept: null })).toBe(30);
    expect(windowStart({ keys: rows(8), limit: 20, kept: null })).toBe(0);
  });

  test("rows arriving at the end never push the first mounted row out", () => {
    // The person's reply, the agent's quick line and a notice land while the list glides down: the window grows.
    let keys = rows(50);
    const first = windowStart({ keys, limit: 20, kept: null });
    for (let i = 50; i < 53; i++) {
      keys = [...keys, `m${i}`];
      expect(windowStart({ keys, limit: 20, kept: keys[first] ?? null })).toBe(first);
    }
    expect(windowOverflows(keys.length, first, 20)).toBe(true);
  });

  test("the divider going away doesn't drop the rows it held either", () => {
    const keys = rows(60);
    const held = windowStart({ keys, limit: 20, kept: null, focus: [{ index: 10, before: 4 }] });
    expect(held).toBe(6);
    expect(windowStart({ keys, limit: 20, kept: keys[held] ?? null })).toBe(6);
  });

  test("a trim at rest gives the extra rows back", () => {
    const keys = rows(53);
    expect(windowStart({ keys, limit: 20, kept: null })).toBe(33);
    expect(windowOverflows(keys.length, 33, 20)).toBe(false);
  });

  test("older rows still mount on the way up", () => {
    const keys = rows(80);
    expect(windowStart({ keys, limit: 40, kept: "m60" })).toBe(40);
  });

  test("a kept row that is gone (another conversation, a deleted message) is ignored", () => {
    expect(windowStart({ keys: rows(50), limit: 20, kept: "other" })).toBe(30);
  });

  test("a linked message stays mounted with a few before it", () => {
    expect(windowStart({ keys: rows(50), limit: 20, kept: null, focus: [{ index: 12, before: 8 }] })).toBe(4);
    expect(windowStart({ keys: rows(50), limit: 20, kept: null, focus: [{ index: -1, before: 8 }] })).toBe(30);
  });
});

describe("the conversation's timeline goes through the rule", () => {
  test("ChannelPage picks its window start with `windowStart` and trims only at rest", async () => {
    const src = await Bun.file(new URL("../src/pages/ChannelPage.tsx", import.meta.url)).text();
    // The live store and mutable refs rely on manual memoization. An import above this directive disables it.
    expect(src).toMatch(/^(?:\s|\/\/[^\n]*\n)*"use no memo";/);
    expect(src).toContain("windowStart({");
    expect(src).not.toMatch(/items\.length - limit/);
    // The trim is a debounce: every scroll clears the pending one, so it lands only after the list stopped.
    expect(src).toMatch(/const onScroll = \(\) => \{\s*if \(trimTimer !== null\) clearTimeout\(trimTimer\);/);
  });
});
