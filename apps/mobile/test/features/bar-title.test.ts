import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ui = (path: string) => readFileSync(join(import.meta.dir, "../../src/ui", path), "utf8");

/** Android's bar sets the title flush against a view of ours on its left: the back plate covered the first letter. */
describe("the title on Android's bar", () => {
  test("every view of ours on the bar's left goes through BarLeft, which keeps the title clear of it", () => {
    expect(ui("BarLeft.tsx")).toContain("export const BAR_LEFT_GAP = 12;");
    expect(ui("BarLeft.tsx")).toContain("paddingRight: BAR_LEFT_GAP");
    for (const file of ["navigation.tsx", "headerActions.tsx"]) {
      const source = ui(file);
      // Each `headerLeft` the bar is given opens on BarLeft, never on the button or the slot alone.
      const given =
        source.match(/(?:options\.)?headerLeft(?::| =)[\s\S]*?(?=undefined;|\) : null,|<\/BarLeft>)/g) ?? [];
      expect(given.length).toBeGreaterThan(0);
      for (const each of given) expect(each).toContain("<BarLeft>");
    }
  });

  test("useHeaderActionOptions never assigns headerLeft: undefined on Android, so plateBack stays intact", () => {
    const source = ui("headerActions.tsx");
    expect(source).toContain("if (hasLeft) {\n        options.headerLeft = () => (");
    expect(source).not.toMatch(/options\.headerLeft\s*=\s*hasLeft[\s\S]*?:\s*undefined;/);
  });
});
