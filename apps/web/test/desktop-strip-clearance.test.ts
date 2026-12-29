import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/*
 * Outside the workspace the desktop app lays a fixed strip over the page's top (DesktopWindow.tsx `DesktopDragStrip`,
 * desktop.css `.titlebar-strip`): it drags the window and, on Windows, holds the minimize, maximize and close buttons.
 * One shared token (`--desktop-strip-h`, defined in desktop.css only for Mac and Windows outside full screen) gives
 * every non-workspace page its top clearance, so no page hardcodes per-platform magic numbers and Linux / full screen
 * / browsers keep 0px.
 */
const read = (rel: string) => readFileSync(path.join(import.meta.dir, "../src", rel), "utf8");
const desktopCss = read("desktop.css");

const TOP_SURFACES: Array<{ file: string; selector: string; prop: RegExp }> = [
  { file: "components/auth.css", selector: ".auth__logo", prop: /top\s*:[^;]*--desktop-strip-h/ },
  { file: "components/auth.css", selector: ".auth__lang", prop: /top\s*:[^;]*--desktop-strip-h/ },
  {
    file: "pages/onboarding/first-run.css",
    selector: ".frun__top",
    prop: /padding(?:-top)?\s*:[^;]*--desktop-strip-h/,
  },
  { file: "layout.css", selector: ".onb__rail", prop: /padding(?:-top)?\s*:[^;]*--desktop-strip-h/ },
  { file: "pages/report-bug.css", selector: ".t3", prop: /padding(?:-top)?\s*:[^;]*--desktop-strip-h/ },
  { file: "layout.css", selector: ".page", prop: /padding(?:-top)?\s*:[^;]*--desktop-strip-h/ },
];

describe("pages outside the workspace clear the desktop drag strip via one shared token", () => {
  test("desktop.css defines --desktop-strip-h once for Mac and Windows outside full screen and resets it in .shell/.ac-dialog", () => {
    expect(desktopCss).toMatch(/:root\s*\{[^}]*--desktop-strip-h\s*:\s*0px\s*;/);
    expect(desktopCss).toMatch(
      /html:is\(\[data-desktop="mac"\],\s*\[data-desktop="windows"\]\):not\(\[data-fullscreen\]\)\s*\{[^}]*--desktop-strip-h\s*:\s*var\(--titlebar-h\)\s*;/,
    );
    expect(desktopCss).toMatch(/\.shell,\s*\.ac-dialog\s*\{[^}]*--desktop-strip-h\s*:\s*0px\s*;/);
    // No per-page overrides left in desktop.css for auth/first-run/onboarding.
    expect(desktopCss).not.toMatch(/data-desktop[^}]*\.auth__(?:logo|lang)/);
    expect(desktopCss).not.toMatch(/data-desktop[^}]*\.frun__top/);
  });

  test("the current onboarding column starts below its strip-clearing header", () => {
    const page = read("pages/OnboardingPage.tsx");
    const header = page.indexOf('<header className="frun__top"');
    expect(page).toMatch(/<div className="frun">\s*<header className="frun__top"/);
    const end = page.indexOf("</header>", header);
    expect(end).toBeGreaterThan(header);
    expect(page.indexOf('<main className="frun__main"')).toBeGreaterThan(end);
    expect(read("pages/onboarding/first-run.css")).toMatch(
      /\.frun\s*\{[^}]*display: flex;[^}]*flex-direction: column;/,
    );
  });
  for (const { file, selector, prop } of TOP_SURFACES) {
    test(`${selector} (${file}) uses --desktop-strip-h`, () => {
      const css = read(file);
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const matches = [...css.matchAll(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))];
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.some(([, body]) => prop.test(body ?? ""))).toBe(true);
    });
  }
});
