import { describe, expect, test } from "bun:test";
import { routineReportOf } from "../src/lib/routines";

describe("routineReportOf", () => {
  test("reads the parts, leaving out empty items, and nothing new only with a headline", () => {
    expect(
      routineReportOf({ routineReport: { checked: ["Gmail", " "], missing: [], next: ["DM"], nothingNew: true } }),
    ).toEqual({ checked: ["Gmail"], missing: [], next: ["DM"], blocked: null, headline: null, nothingNew: false });
    expect(routineReportOf({ routineReport: { nothingNew: true, headline: "Nada novo." } })?.nothingNew).toBe(true);
  });

  test("none when the message has no parts worth showing", () => {
    expect(routineReportOf({})).toBeNull();
    expect(routineReportOf({ routineReport: { checked: [], headline: "  " } })).toBeNull();
    expect(routineReportOf(null)).toBeNull();
  });
});
