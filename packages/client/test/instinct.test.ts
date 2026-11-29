import { describe, expect, test } from "bun:test";
import { centsOf, reaisOf } from "../src/lib/instinct";

/** Instinct mode's purchase limit as both apps read and show it (docs/adr/doug-0080-instinct-mode.md). */
describe("the purchase limit", () => {
  test("reais typed as people type them, in cents; empty is no limit", () => {
    expect(centsOf("200")).toBe(20_000);
    expect(centsOf("R$ 1.250,50")).toBe(125_050);
    expect(centsOf("  ")).toBeNull();
    expect(centsOf("dez")).toBeUndefined();
    expect(centsOf("-5")).toBeUndefined();
    expect(centsOf("100001")).toBeUndefined();
  });

  test("shown back as typed", () => {
    expect(reaisOf(null)).toBe("");
    expect(reaisOf(20_000)).toBe("200");
    expect(reaisOf(125_050)).toBe("1.250,5");
    expect(centsOf(reaisOf(125_050))).toBe(125_050);
  });
});
