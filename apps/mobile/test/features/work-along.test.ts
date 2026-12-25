import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("tab layout after work-along strip removal (ADR 0128 addendum)", () => {
  test("tabs reserve room and never mount the retired AlongStrip overlay", () => {
    // The tab roots keep its room at their lists' end, so no row moves under it; the bar's layout always gives it.
    const shell = readFileSync(join(import.meta.dir, "../../src/features/shell/TabScreen.tsx"), "utf8");
    expect(shell).toContain("paddingBottom: chrome.end + (foot?.height ?? 0)");
    // An iPad has no bar at the foot (`useTabChrome`): the phone's room there is the same as ever.
    const chrome = readFileSync(join(import.meta.dir, "../../src/features/shell/tab-chrome.ts"), "utf8");
    expect(chrome).toContain("tabRootEnd(Platform.OS, safe.bottom)");
    // The redesign keeps nothing over the floating bar: the tabs give no strip (who works shows in the places' rows).
    const layout = readFileSync(join(import.meta.dir, "../../app/(app)/(tabs)/_layout.tsx"), "utf8");
    expect(layout).not.toContain("<AlongStrip");
    expect(layout).not.toContain("TabFoot.Provider");
  });
});
