import { describe, expect, test } from "bun:test";
import { exhaust } from "@dougbot/ui/testing/property";
import { Glob } from "bun";
import { sourceRules } from "./built-css";

const ROOT = new URL("../../../", import.meta.url).pathname;
/** While a mouse, a finger or a pen leads, <html> has data-pointer (`trackInput`): no rule draws a ring then. */
const KEYS_ONLY = "html:not([data-pointer]) ";
/** Ink, or a color of its own, where the design system's gray ring belongs. */
const OWN_COLOR = /var\(--(ink|ink2|frame-ink|sky-ink)\)|#[0-9a-f]{3,8}\b|rgba?\(/i;
/** Drawn on a surface of their own (the welcome sky, an agent's colored frame), where gray wouldn't show. */
const OWN_SURFACES = [".sky-welcome__close", ".welcome-card__", ".brw-mf__now", ".vr-post__slide", ".vr-post__nav"];

const sheets = ["packages/ui/src/styles/components.css", ...new Glob("apps/web/src/**/*.css").scanSync(ROOT)];
const rings: { path: string; selector: string; colors: string[] }[] = [];
const tips: { path: string; selector: string }[] = [];
for (const path of sheets) {
  const css = await Bun.file(ROOT + path).text();
  if (!css.includes(":focus")) continue;
  for (const { selectors, media, declarations } of sourceRules(css)) {
    const ink = declarations.filter(([p]) => /^(outline|outline-color|box-shadow)$/.test(p));
    for (const selector of selectors) {
      if (!selector.includes(":focus")) continue;
      if (
        ink.length &&
        selector.replace(/:not\((?:[^()]|\([^()]*\))*\)/g, "").includes(":focus-visible") &&
        !selector.startsWith("html[data-pointer]")
      ) {
        rings.push({ path, selector, colors: ink.map(([, v]) => v) });
      }
      // A tap on touch has no hover to go by: that's the press's own focus.
      if (
        !media.includes("(hover: none)") &&
        /:focus(-visible|-within)?\b.*(__tip|__note-tip|\.ac-msg__actions|__gutter-time|\.ac-react--add)/.test(selector)
      )
        tips.push({ path, selector });
    }
  }
}

describe("focus rings", () => {
  test("8c566c11e2: every keyboard ring is for the keys only, in the design system's colors", () => {
    expect(
      exhaust(rings, ({ selector, colors }) => {
        expect(selector.startsWith(KEYS_ONLY) || selector.startsWith(`:where(${KEYS_ONLY.trim()})`)).toBe(true);
        if (!OWN_SURFACES.some((s) => selector.includes(s)))
          for (const color of colors) expect(color).not.toMatch(OWN_COLOR);
      }),
    ).toBeGreaterThan(0);
  });

  test("tips and row controls only open for keyboard focus", () => {
    expect(exhaust(tips, ({ selector }) => expect(selector).toStartWith(KEYS_ONLY))).toBeGreaterThan(0);
  });
});
