import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { BACKDROP_IN, backdropOpacity } from "../src/ui/status-backdrop";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

function files(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) return files(path);
    return path.endsWith(".tsx") ? [path] : [];
  });
}

// iPhone QA at the largest accessibility text size: the welcome screen's title, scrolled up, drew over the clock and
// the battery. A full screen that scrolls with no bar of its own lays the page's ground behind the status bar.
test("the backdrop comes in as the page scrolls and stays out at rest", () => {
  expect(backdropOpacity(0)).toBe(0);
  expect(backdropOpacity(-40)).toBe(0);
  expect(backdropOpacity(Number.NaN)).toBe(0);
  expect(backdropOpacity(BACKDROP_IN / 2)).toBeCloseTo(0.5, 6);
  expect(backdropOpacity(BACKDROP_IN)).toBe(1);
  expect(backdropOpacity(600)).toBe(1);
});

test("the screens before the app (both scaffolds) and the crash screen draw it", () => {
  const scaffold = read("src/ui/auth/AuthScaffold.tsx");
  expect(scaffold.match(/<StatusBarBackdrop scrolled=\{scrolled\} \/>/g)?.length).toBe(2);
  expect(read("src/features/shared/ScreenError.tsx")).toContain("<StatusBarBackdrop");
});

test("a scroll whose content starts under the status bar (its padding takes the top inset) draws the backdrop", () => {
  const offenders: string[] = [];
  for (const file of [...files("src"), ...files("app")]) {
    const text = read(file);
    // The content container's own top padding is the safe area: the words scroll up into the status bar.
    const startsUnderClock = /contentContainerStyle=\{[^\n]*paddingTop:\s*(?:Math\.max\()?insets\.top/.test(text);
    if (startsUnderClock && !text.includes("<StatusBarBackdrop")) offenders.push(relative(root, join(root, file)));
  }
  expect(offenders).toEqual([]);
});
