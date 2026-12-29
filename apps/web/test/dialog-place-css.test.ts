import { expect, test } from "bun:test";
import { join } from "node:path";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { Glob } from "bun";
import { atRule, builtCss, rules, sourceRules } from "./built-css";

const REPO = join(import.meta.dir, "../../..");
const ROOTS = ["apps/web/src", "packages/ui/src"];

async function files(pattern: string) {
  const out: { path: string; text: string }[] = [];
  for (const root of ROOTS)
    for await (const f of new Glob(pattern).scan(join(REPO, root)))
      out.push({ path: `${root}/${f}`, text: await Bun.file(join(REPO, root, f)).text() });
  return out;
}

/** The classes the app hands a dialog of the kit (`<Dialog className=…>`, `<DetailsDialog className=…>`). */
async function dialogClasses() {
  const classes = new Set(["ac-dialog", "ac-details"]);
  for (const { text } of await files("**/*.tsx"))
    for (const m of text.matchAll(/<(?:Dialog|DetailsDialog)\b((?:.*\n){0,14})/g)) {
      const given = m[1]?.match(/className=(\{[\s\S]*?\}|"[^"]*")/)?.[1] ?? "";
      for (const s of given.matchAll(/"([^"]+)"/g)) for (const c of s[1]?.split(/\s+/) ?? []) if (c) classes.add(c);
    }
  return classes;
}

// The kit's entrance and exit (`ac-dialog-in`, `ac-dialog-out`) move a dialog from where it sits. A dialog placed
// elsewhere by its own `transform` (a picture's full-screen viewer, a side panel) kept the centered one's
// `translate(-50%, -50%)` in those keyframes: it opened and closed half a screen up and left of its place and jumped
// back. Where a dialog sits is `--ac-dialog-place`, which the keyframes read; no dialog sets `transform` itself.
test("a dialog sets where it sits by --ac-dialog-place, never by transform", async () => {
  const classes = await dialogClasses();
  const mine = (compound: string) =>
    [...compound.matchAll(/\.([\w-]+)/g)].some(
      ([, name = ""]) => classes.has(name) || classes.has(name.split("--")[0] ?? ""),
    );
  const found: string[] = [];
  for (const { path, text } of await files("**/*.css")) {
    if (!text.includes("transform")) continue;
    for (const { selectors, declarations } of sourceRules(text)) {
      for (const [p, value] of declarations) {
        if (p !== "transform" || value === "var(--ac-dialog-place)") continue;
        const subjects = selectors.filter((s) => mine(s.split(/[\s>+~]+/).pop() ?? ""));
        if (subjects.length) found.push(`${path}: ${subjects.join(", ")} { transform: ${value} }`);
      }
    }
  }
  expect(found).toEqual([]);
});

test("b583874878: both dialog motions preserve placement at every transform stop", async () => {
  const sheets = {
    source: await Bun.file(join(REPO, "packages/ui/src/styles/components.css")).text(),
    built: await builtCss(),
  };
  exhaust(product(["source", "built"] as const, ["in", "out"]), ([version, direction]) => {
    const frames = rules(atRule(sheets[version], `@keyframes ac-dialog-${direction}`));
    const transforms = frames.flatMap((r) => r.declarations).filter(([p]) => p === "transform");
    expect(transforms.length).toBeGreaterThan(0);
    for (const [, value] of transforms) expect(value).toStartWith("var(--ac-dialog-place)");
  });
});
