import { describe, expect, test } from "bun:test";
import type { VaultItem } from "@dougbot/client";
import { senderOf } from "../src/components/EmailLetter";
import { sortItems } from "../src/components/vault/lib";
import { computeWindowRange } from "../src/hooks/useWindowRange";

function referenceSenderOf(from: string) {
  const [, name = "", address = ""] = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(from) ?? [];
  return name ? { name, address } : { name: address || from, address: "" };
}

describe("senderOf linear parser parity", () => {
  const cases = [
    "Ana <ana@acme.com>",
    '  "Ana Silva"  <ana@acme.com>  ',
    '  "Ana " <ana@acme.com>',
    ' "Ana  <ana@acme.com>',
    'Ana" <ana@acme.com>',
    '"" <ana@acme.com>',
    '  ""  <ana@acme.com>',
    '  """  <ana@acme.com>',
    '  "  <ana@acme.com>',
    ' " " <ana@acme.com>',
    '  Ana " <ana@acme.com>',
    'Ana "Bob" <ana@acme.com>',
    "   <ana@acme.com>",
    "ana@acme.com",
    "Ana <>",
    "Ana <a@b> <c@d>",
    "a <b <c>",
    "Ana <a@b>>",
    "Ana <a@b> trailing",
    "",
    "   ",
    '  "  Ana  "  <ana@acme.com>  ',
  ];

  test("matches the original regex on every normal, quoted, spaced, and malformed case", () => {
    for (const input of cases) {
      expect(senderOf(input)).toEqual(referenceSenderOf(input));
    }
  });

  test("handles 50k adversarial non-matching input in linear time", () => {
    const evil = `"${" ".repeat(50_000)}x`;
    const t0 = performance.now();
    const out = senderOf(evil);
    const ms = performance.now() - t0;
    expect(out).toEqual({ name: evil, address: "" });
    expect(ms).toBeLessThan(20);
  });
});

describe("computeWindowRange", () => {
  test("does not window at or below threshold", () => {
    expect(computeWindowRange(0, 48, 0, 800)).toEqual({ start: 0, end: 0, topPad: 0, bottomPad: 0, windowed: false });
    expect(computeWindowRange(60, 48, 0, 800)).toEqual({
      start: 0,
      end: 60,
      topPad: 0,
      bottomPad: 0,
      windowed: false,
    });
  });

  test("windows large lists and tracks scroll offset with overscan", () => {
    const top = computeWindowRange(200, 50, 0, 500, 60, 5, 1);
    expect(top).toEqual({ start: 0, end: 15, topPad: 0, bottomPad: 185 * 50, windowed: true });

    const mid = computeWindowRange(200, 50, 1000, 500, 60, 5, 1);
    // firstVisibleRow = 20, visibleRows = 10 -> [15, 35)
    expect(mid).toEqual({ start: 15, end: 35, topPad: 15 * 50, bottomPad: 165 * 50, windowed: true });

    const end = computeWindowRange(200, 50, 9800, 500, 60, 5, 1);
    expect(end.end).toBe(200);
    expect(end.bottomPad).toBe(0);
    expect(end.windowed).toBe(true);
  });

  test("falls back to a non-zero viewport height in headless/DOM-less tests", () => {
    const slice = computeWindowRange(150, 48, 0, 0, 60, 10, 1);
    expect(slice.windowed).toBe(true);
    expect(slice.start).toBe(0);
    expect(slice.end).toBeGreaterThan(10);
    expect(slice.end).toBeLessThan(150);
  });

  test("supports multi-column grids", () => {
    const grid = computeWindowRange(100, 200, 400, 600, 60, 2, 4);
    // totalRows = 25, firstVisibleRow = 2, visibleRows = 3 -> rows [0, 7) -> items [0, 28)
    expect(grid).toEqual({ start: 0, end: 28, topPad: 0, bottomPad: 18 * 200, windowed: true });
  });
});

describe("vault sortItems with cached Intl.Collator", () => {
  const mk = (id: string, title: string, lastUsedAt: string | null): VaultItem =>
    ({
      id,
      title,
      lastUsedAt,
      kind: "login",
      scope: "team",
      access: { everyone: true, roleIds: [], userIds: [], allAgents: false, agentIds: [] },
    }) as unknown as VaultItem;

  test("sorts most recently used first, then locale-aware by title", () => {
    const items = [
      mk("1", "Zebra", null),
      mk("2", "Árvore", null),
      mk("3", "Banco", null),
      mk("4", "Old", "2026-01-01T00:00:00Z"),
      mk("5", "New", "2026-05-01T00:00:00Z"),
    ];
    expect(sortItems(items, "pt-BR").map((i) => i.id)).toEqual(["5", "4", "2", "3", "1"]);
  });
});
