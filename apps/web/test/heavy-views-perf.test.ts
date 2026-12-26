import { describe, expect, test } from "bun:test";
import type { Memory } from "@dougbot/client";
import { type SheetData, sheetLocale } from "@dougbot/live/spreadsheet";
import type { TFunction } from "i18next";
import { dueWords } from "@/components/kanban/parts";
import { WorkbookSource } from "@/components/live/spreadsheet/source";
import { listDays, shortDay } from "@/components/portal/PlanBoard";
import { computeWindowRange, windowSegments } from "@/hooks/useWindowRange";
import { memorySource } from "@/pages/MemoryPage";

describe("useWindowRange pure math", () => {
  test("never windows lists at or under threshold", () => {
    const r = computeWindowRange({
      count: 100,
      rowHeight: 20,
      overscan: 10,
      threshold: 100,
      viewportHeight: 600,
      visibleTop: 0,
      visibleBottom: 600,
      laidOut: true,
    });
    expect(r).toEqual({ start: 0, end: 100, topPx: 0, bottomPx: 0, windowed: false });
  });

  test("unlaid-out environments keep a bounded initial window without collapsing to empty", () => {
    const r = computeWindowRange({
      count: 1200,
      rowHeight: 20,
      overscan: 15,
      threshold: 150,
      viewportHeight: 0,
      visibleTop: 0,
      visibleBottom: 0,
      laidOut: false,
    });
    expect(r.windowed).toBe(true);
    expect(r.start).toBe(0);
    expect(r.end).toBeGreaterThan(20);
    expect(r.end).toBeLessThan(150);
    expect(r.topPx).toBe(0);
    expect(r.bottomPx).toBe((1200 - r.end) * 20);
  });

  test("computes exact visible slice + overscan when scrolled", () => {
    const r = computeWindowRange({
      count: 1000,
      rowHeight: 40,
      overscan: 5,
      threshold: 80,
      viewportHeight: 400,
      visibleTop: 4000,
      visibleBottom: 4400,
      laidOut: true,
    });
    expect(r).toEqual({
      start: 95,
      end: 115,
      topPx: 95 * 40,
      bottomPx: (1000 - 115) * 40,
      windowed: true,
    });
  });

  test("collapses completely off-screen sections to a full-height spacer", () => {
    const r = computeWindowRange({
      count: 500,
      rowHeight: 20,
      overscan: 10,
      threshold: 150,
      viewportHeight: 600,
      visibleTop: -5000,
      visibleBottom: -4400,
      laidOut: true,
    });
    expect(r).toEqual({ start: 0, end: 0, topPx: 10_000, bottomPx: 0, windowed: true });
  });

  test("windowSegments preserves pinned rows above and below the viewport with exact spacer height", () => {
    const segs = windowSegments(500, 100, 140, 20, [5, 110, 300, 5]);
    expect(segs).toEqual([
      { kind: "spacer", key: "sp-0", height: 5 * 20 },
      { kind: "range", start: 5, end: 6 },
      { kind: "spacer", key: "sp-1", height: 94 * 20 },
      { kind: "range", start: 100, end: 140 },
      { kind: "spacer", key: "sp-2", height: 160 * 20 },
      { kind: "range", start: 300, end: 301 },
      { kind: "spacer", key: "sp-3", height: 199 * 20 },
    ]);
    // Total represented rows = 5 + 1 + 94 + 40 + 160 + 1 + 199 = 500
    const totalRows = segs.reduce((n, s) => n + (s.kind === "spacer" ? s.height / 20 : s.end - s.start), 0);
    expect(totalRows).toBe(500);
  });
});

describe("WorkbookSource fast paths", () => {
  test("small-range byKey fast path matches full-sheet values and caches used() bounds", () => {
    const cells: SheetData["cells"] = [];
    for (let r = 0; r < 100; r++) {
      for (let c = 0; c < 10; c++) {
        if ((r + c) % 3 === 0) continue;
        cells.push({
          r,
          c,
          v: r * 10 + c,
          ...(c === 0 ? { s: { nf: "#,##0" } } : {}),
        });
      }
    }
    // Style-only cell past the last value cell must not extend `used()`.
    cells.push({ r: 150, c: 12, s: { b: 1 } });
    // Error cell at (105, 8) should extend `used()`.
    cells.push({ r: 105, c: 8, e: "#DIV/0!" });

    const sheet: SheetData = { name: "S", rows: 200, cols: 20, cells };
    const src = new WorkbookSource(sheet, "0", sheetLocale("pt-BR"));

    // Small range hits byKey fast path (area=9 <= byKey.size).
    const small = [...src.values({ r1: 10, c1: 0, r2: 12, c2: 2 })];
    const expected = cells
      .filter((cell) => cell.r >= 10 && cell.r <= 12 && cell.c >= 0 && cell.c <= 2)
      .sort((a, b) => a.r - b.r || a.c - b.c)
      .map((cell) => (cell.s?.nf ? { value: cell.v ?? null, nf: cell.s.nf } : { value: cell.v ?? null }));
    expect(small).toEqual(expected);

    // Whole-sheet range takes full-scan path (area=4000 > byKey.size) and includes error cell.
    const all = [...src.values({ r1: 0, c1: 0, r2: 199, c2: 19 })];
    expect(all.some((x) => typeof x.value === "object" && x.value !== null && "error" in x.value)).toBe(true);

    // `used()` returns stable cached bounds ignoring style-only cell at (150, 12).
    const u1 = src.used();
    const u2 = src.used();
    expect(u1).toEqual({ r: 105, c: 9 });
    expect(u2).toBe(u1);
  });
});

describe("cached date formatters parity", () => {
  test("dueWords formats same-year and cross-year dates consistently across repeated calls", () => {
    const now = new Date(2026, 5, 1);
    const sameYear1 = dueWords("en-US", "2026-11-05", now);
    const sameYear2 = dueWords("en-US", "2026-11-05", now);
    expect(sameYear1).toBe(sameYear2);
    expect(sameYear1).not.toContain("2026");

    const otherYear = dueWords("en-US", "2027-01-15", now);
    expect(otherYear).toContain("2027");
  });

  test("PlanBoard shortDay and listDays format dates cleanly with cached Intl.DateTimeFormat", () => {
    const now = new Date(2026, 10, 1);
    expect(shortDay("en-US", "2026-12-03", now)).toBe("Dec 3");
    expect(shortDay("en-US", "2027-12-03", now)).toContain("2027");
    expect(listDays("en-US", { from: "2026-12-01", to: "2026-12-07" })).toBe("1–7 Dec");
  });

  test("memorySource formats origin dates via cached formatShortDate", () => {
    const t = ((key: string, opts?: Record<string, string>) => {
      if (key === "memory.origin.user") return `Escrito por ${opts?.name}`;
      if (key === "memory.origin.inChannel") return ` em #${opts?.channel}`;
      return opts?.defaultValue ?? key;
    }) as unknown as TFunction;
    const m = {
      source: "fallback",
      origin: { by: "user", name: "Walter", channel: "eng", at: "2026-10-12T12:00:00Z" },
    } as unknown as Memory;
    const out = memorySource(t, "pt-BR", m);
    expect(out).toStartWith("Escrito por Walter em #eng · 12 ");
    expect(out).not.toContain(".");
  });
});
