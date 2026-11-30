import { describe, expect, test } from "bun:test";
import path from "node:path";
import { atRule, declarations, topLevel } from "./built-css";

const ROOT = path.join(import.meta.dir, "../../..");
const sheet = () => Bun.file(path.join(ROOT, "apps/web/src/pages/portal.css")).text();
const last = (pairs: (readonly [string, string])[], property: string) => pairs.findLast(([p]) => p === property)?.[1];

const THREE = ".ac-seg__item ~ .ac-seg__item ~ .ac-seg__item";
const ROW = `[data-theme] .page.portal .portal-tabs:has(> .portal-views):has(> .ac-seg:first-child ${THREE})`;
const TABS = `[data-theme] .page.portal .portal-tabs:has(> .portal-views) > .ac-seg:first-child:has(${THREE})`;

describe("the portal's tabs on a phone", () => {
  test("Cronograma, Materiais and Por etapa take a row of their own, Quadro | Calendário the next one", async () => {
    const phone = atRule(await sheet(), "@media (max-width: 760px)");
    // Three tabs and the schedule's two views ran over each other at 390 px: the row wraps…
    expect(last(declarations(phone, ROW), "flex-wrap")).toBe("wrap");
    // …and the tabs fill it, so the views go under them.
    expect(last(declarations(phone, TABS), "flex")).toBe("1 1 100%");
  });

  test("with two tabs (no Por etapa) nothing changes: they still share one row with the views", async () => {
    const phone = atRule(await sheet(), "@media (max-width: 760px)");
    const twoTabs = "[data-theme] .page.portal .portal-tabs > .ac-seg:first-child";
    expect(last(declarations(phone, twoTabs), "flex")).toBe("1 1 0");
    expect(last(declarations(phone, "[data-theme] .page.portal .portal-tabs"), "flex-wrap")).toBeUndefined();
  });
});

describe("the portal board's feathered edges", () => {
  test("transparent portal-canvas overrides reset --canvas to the page surface so dark mode has no white fog", async () => {
    const raw = await sheet();
    const css = topLevel(raw);
    expect(last(declarations(css, "[data-theme] .page.portal .portal-canvas"), "--canvas")).toBe(
      "var(--lab-pane, var(--vd-base))",
    );
    expect(last(declarations(css, ".portal-plan .portal-canvas"), "--canvas")).toBe(
      "var(--lab-pane, var(--vd-base, var(--pane)))",
    );
    const reduced = atRule(raw, "@media (prefers-reduced-transparency: reduce)");
    expect(reduced).toContain("backdrop-filter: none");
  });
});
