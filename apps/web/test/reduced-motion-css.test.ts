import { expect, test } from "bun:test";
import path from "node:path";
import { exhaust } from "@dougbot/ui/testing/property";
import { Glob } from "bun";
import { sourceRules } from "./built-css";

const ROOT = path.join(import.meta.dir, "../../..");
const SOURCES = ["apps/web/src", "packages/ui/src", "apps/desktop/src"];

test("0cf8832fed: with reduced motion nothing loops: every endless animation runs only when motion is allowed, or is turned off", async () => {
  let checked = 0;
  for (const dir of SOURCES) {
    for await (const file of new Glob("**/*.css").scan(path.join(ROOT, dir))) {
      const css = await Bun.file(path.join(ROOT, dir, file)).text();
      if (!css.includes("infinite")) continue;
      const rules = sourceRules(css);
      const off = new Set(
        rules
          .filter(
            (r) =>
              r.media.some((m) => m.includes("prefers-reduced-motion: reduce")) &&
              r.declarations.some(([name, value]) => name === "animation" && /^none\b/.test(value)),
          )
          .flatMap((r) => r.selectors),
      );
      for (const rule of rules) {
        if (!rule.declarations.some(([name, value]) => name.startsWith("animation") && /\binfinite\b/.test(value)))
          continue;
        const gated = rule.media.some((m) => m.includes("prefers-reduced-motion: no-preference"));
        checked += exhaust(rule.selectors, (selector) => {
          expect(gated || off.has("*") || off.has(selector), `${dir}/${file}: ${selector}`).toBe(true);
        });
      }
    }
  }
  expect(checked).toBeGreaterThan(0);
});
