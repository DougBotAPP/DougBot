import { describe, expect, test } from "bun:test";
import { atRule, builtCss, declarations, rules, topLevel } from "./built-css";

const css = await builtCss();
const top = topLevel(css);
const last = (sheet: string, selector: string, property: string) =>
  declarations(sheet, selector)
    .filter(([p]) => p === property)
    .at(-1)?.[1];

describe("permissions matrix sticky header and first column", () => {
  test("scrolls on both axes with a bounded height and separate borders so hairlines stay with sticky cells", () => {
    const overflow = last(top, ".level-matrix", "overflow");
    if (overflow) {
      expect(overflow).toBe("auto");
    } else {
      expect(last(top, ".level-matrix", "overflow-x")).toBe("auto");
      expect(last(top, ".level-matrix", "overflow-y")).toBe("auto");
    }
    expect(last(top, ".level-matrix", "max-height")?.replace(/\s+/g, "")).toBe("min(70vh,640px)");
    expect(last(top, ".level-matrix table", "border-collapse")).toBe("separate");
    expect(last(top, ".level-matrix table", "border-spacing")).toBe("0");
    expect(last(top, ".level-matrix th", "border-bottom")).toBe("1px solid var(--line)");
    expect(last(top, ".level-matrix td", "border-bottom")).toBe("1px solid var(--line)");
    expect(last(top, ".level-matrix tbody tr:last-child th", "border-bottom")).toBe("0");
    expect(last(top, ".level-matrix tbody tr:last-child td", "border-bottom")).toBe("0");
  });

  test("pins the header row on top, the agent column on the left, and the top-left corner above both", () => {
    expect(last(top, ".level-matrix thead th", "position")).toBe("sticky");
    expect(last(top, ".level-matrix thead th", "top")).toBe("0");
    expect(last(top, ".level-matrix thead th", "z-index")).toBe("2");
    expect(last(top, ".level-matrix thead th", "background")).toBe("var(--level-matrix-bg)");

    expect(last(top, ".level-matrix tbody th:first-child", "position")).toBe("sticky");
    expect(last(top, ".level-matrix tbody th:first-child", "left")).toBe("0");
    expect(last(top, ".level-matrix tbody th:first-child", "z-index")).toBe("1");
    expect(last(top, ".level-matrix tbody th:first-child", "background")).toBe("var(--level-matrix-bg)");
    expect(last(top, ".level-matrix tbody th:first-child", "border-right")).toBe("1px solid var(--line)");

    expect(last(top, ".level-matrix thead th:first-child", "left")).toBe("0");
    expect(last(top, ".level-matrix thead th:first-child", "z-index")).toBe("3");
    expect(last(top, ".level-matrix thead th:first-child", "border-right")).toBe("1px solid var(--line)");

    const hover = atRule(css, "@media (hover: hover)");
    expect(last(hover, ".level-matrix tbody tr:hover th", "background")).toContain("var(--level-matrix-bg)");
    expect(last(hover, ".level-matrix tbody tr:hover td", "background")).toContain("var(--level-matrix-bg)");
  });

  test("keeps an opaque surface token in base, vidro glass and lab themes so scrolling cells never bleed through", () => {
    expect(last(top, ".level-matrix", "--level-matrix-bg")).toBe("var(--surface-raised)");
    expect(last(top, '[data-theme="dark"] .level-matrix', "--level-matrix-bg")).toContain("var(--vd-base)");
    expect(last(top, '[data-theme="light"] .level-matrix', "--level-matrix-bg")).toBe("var(--vd-base)");
    expect(last(top, 'html[data-shape="lab"] .level-matrix', "--level-matrix-bg")).toBe("var(--lab-raised)");
  });

  test("never applies the left-edge scroll-fade mask to the sticky permissions matrix", () => {
    const fadeRules = rules(css).filter(
      (r) =>
        r.selectors.includes(".level-matrix") &&
        r.declarations.some(([p, v]) => p.startsWith("animation") && v.includes("ac-scroll-fade")),
    );
    expect(fadeRules).toEqual([]);
  });

  test("bounds the sticky agent column on desktop and mobile so narrow screens keep level pills visible", () => {
    const desktop = atRule(css, "@media (min-width: 761px)");
    expect(last(desktop, ".level-matrix th:first-child", "min-width")).toBe("180px");
    expect(last(desktop, ".level-matrix th:first-child", "max-width")).toBe("260px");

    const mobile = atRule(css, "@media (max-width: 760px)");
    expect(last(mobile, ".level-matrix th:first-child", "min-width")).toBe("120px");
    expect(last(mobile, ".level-matrix th:first-child", "max-width")?.replace(/\s+/g, "")).toBe("min(160px,42vw)");
  });
});
