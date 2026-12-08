import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** What the visual QA of 2 December 2026 found, held where each was fixed (ui-polish 6a to 6d). */
const read = (path: string) => readFileSync(join(import.meta.dir, "../../..", path), "utf8");
const rule = (css: string, selector: string) => {
  const from = css.indexOf(`${selector} {`);
  expect(from).toBeGreaterThan(-1);
  return css.slice(from, css.indexOf("}", from));
};

test("a sidebar row has no role tag to squeeze the agent's name: beside it only its time, which holds", () => {
  const css = read("apps/web/src/lab.css");
  // The role was a tag beside the name, cut to "Líder do QG de Tr…" and taking the name's room. Since 8 December 2026
  // it is the row's own line while nothing was said, never a tag.
  expect(css).not.toContain("lab-side__row-tag");
  expect(rule(css, "\n.lab-side__row-time")).toContain("flex: none");
  expect(rule(css, "\n.lab-side__row-name")).toMatch(
    /flex: 0 1 auto;[\s\S]*min-width: 0;[\s\S]*text-overflow: ellipsis/,
  );
});

test("an empty board's thumbnail has no dashed cut-out", () => {
  expect(rule(read("apps/web/src/pages/dashboards.css"), "\n.db-thumb__tile--empty")).not.toContain("dashed");
});

test("a tab is as tall as a toolbar's search: 40", () => {
  expect(rule(read("packages/ui/src/styles/components.css"), "\n.ac-tab")).toContain("min-height: var(--control-h-md)");
});

test("the group's settings list takes its corner from the dialog around it", () => {
  const css = read("packages/ui/src/styles/doug.css");
  expect(rule(css, "[data-theme] .channel-settings__nav")).toContain("border-bottom-left-radius: var(--r-outer)");
  expect(css).not.toMatch(/channel-settings__nav \{\s*--r-outer/);
});

test("the phone's tab bar is dense enough to hide the page's words behind it", () => {
  const capsule = rule(read("packages/ui/src/styles/vidro.css"), "\n.ac-tabbar__capsule");
  expect(Number(/rgba\(16, 18, 16, ([\d.]+)\)/.exec(capsule)?.[1])).toBeGreaterThanOrEqual(0.9);
});

test("the newer server's notice is one line on a phone", () => {
  expect(rule(read("apps/web/src/responsive.css"), "  .server-outdated")).toContain("auto minmax(0, 1fr) auto auto");
});

test("the sidebar's column scrolls and never squeezes the Doug on top, or any other block of it", () => {
  const css = read("apps/web/src/lab.css");
  expect(rule(css, "\n.lab-side__scroll > *")).toContain("flex-shrink: 0");
  expect(rule(css, "\n.lab-folder__row")).toContain("flex-shrink: 0");
  // The lens clips itself, so it has no least height of its own: nothing may let it shrink again.
  expect(css).not.toMatch(/\.lab-side__doug[^{}]*\{[^}]*flex(-shrink)?:\s*[1-9]/);
});
