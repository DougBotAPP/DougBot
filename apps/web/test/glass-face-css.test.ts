import { expect, test } from "bun:test";
import { join } from "node:path";
import { declarations, rules, topLevel } from "./built-css";

const ROOT = join(import.meta.dir, "../../..");
const sheet = async (path: string) => topLevel(await Bun.file(join(ROOT, path)).text());

/** The sheets loaded after the kit's layer (apps/web/src/styles.css), which beat it whatever their specificity. */
const UNLAYERED = [
  "apps/web/src/desktop.css",
  "apps/web/src/over-pages.css",
  "packages/ui/src/styles/doug.css",
  "packages/ui/src/styles/vidro.css",
  "apps/web/src/lab.css",
];

/** A selector that lands on a toast or a menu itself, not on something inside it. */
const onTheGlass = (selector: string) => /\.ac-(toast|menu)(\.[\w-]+|\[[^\]]+\])*$/.test(selector);

test("no rule clears a toast's or a menu's glass layers, which are its whole face", async () => {
  // The vidro's glass is image layers only (tint, a 94% plate, a rim): `background-image: none` on a toast left it
  // with no face, and the app's update card showed the approval bar's buttons through its words.
  const cleared: string[] = [];
  for (const path of UNLAYERED) {
    for (const rule of rules(await sheet(path))) {
      const clears = rule.declarations.some(
        ([property, value]) =>
          (property === "background-image" || property === "background") && /^(none|transparent)$/.test(value),
      );
      if (clears) cleared.push(...rule.selectors.filter(onTheGlass).map((s) => `${path}: ${s}`));
    }
  }
  expect(cleared).toEqual([]);
});

test("in the desktop app, where their blur is off, toasts and menus stand on a solid ground", async () => {
  const desktop = await sheet("apps/web/src/desktop.css");
  expect(declarations(desktop, "html[data-desktop][data-theme] :is(.ac-menu, .ac-toast)")).toContainEqual([
    "background-color",
    "var(--glass-solid)",
  ]);
});
