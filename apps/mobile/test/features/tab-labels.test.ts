import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tabLabelSize } from "../../src/features/shell/places";

const PT = ["Conversas", "Gestão", "Revisão", "Ferramentas"];
/** What the bar draws, in dp: the sp asked times the phone's text size. */
const drawn = (labels: string[], width: number, scale: number) => (tabLabelSize(labels, width, scale) ?? 0) * scale;

/** At Android's largest text the bar's words ended in "…": "Conv…", "Ferra…". */
describe("the tab bar's words at large text", () => {
  test("the bar keeps its own size at the system's normal text and under", () => {
    expect(tabLabelSize(PT, 411, 1)).toBeUndefined();
    expect(tabLabelSize(PT, 411, 0.85)).toBeUndefined();
    expect(tabLabelSize([], 411, 2)).toBeUndefined();
    expect(tabLabelSize(PT, 0, 2)).toBeUndefined();
  });

  test("at 200% the words grow, only as far as the longest one fits its place", () => {
    const big = drawn(PT, 411, 2);
    expect(big).toBeGreaterThan(12);
    expect(big).toBeLessThan(16);
    // "Ferramentas" in Android's face is under 6 ems: it fits its quarter of the screen.
    for (const width of [320, 360, 411]) expect(drawn(PT, width, 2) * 6).toBeLessThanOrEqual(width / 4 - 6);
    // A narrower screen, smaller words; never under the floor, however long a word is.
    expect(drawn(PT, 320, 2)).toBeLessThan(big);
    expect(drawn(["Armazenamentos compartilhados", "b", "c", "d"], 320, 2)).toBeCloseTo(10, 1);
  });

  test("short words grow as the phone asks", () => {
    expect(drawn(["Chat", "Beta"], 411, 1.3)).toBeCloseTo(12 * 1.3, 1);
  });

  test("a wide script counts as wide", () => {
    expect(drawn(["チャットとレビュー", "b", "c", "d"], 360, 2)).toBeLessThan(
      drawn(["Revisão", "b", "c", "d"], 360, 2),
    );
  });

  test("Android's bar is given the size, for its words selected or not", () => {
    const layout = readFileSync(join(import.meta.dir, "../../app/(app)/(tabs)/_layout.tsx"), "utf8");
    expect(layout).toContain('Platform.OS === "android"');
    expect(layout).toContain("tabLabelSize(");
    expect(layout).toContain("default: { color: colors.faint, ...sized }, selected: { color: colors.ink, ...sized }");
  });
});
