import { expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";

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
    [...classes].some((c) => new RegExp(`\\.${c}(?![\\w-])|\\.${c}--[\\w-]+`).test(compound));
  const found: string[] = [];
  for (const { path, text } of await files("**/*.css")) {
    const css = text.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const subjects = (m[1] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => mine(s.split(/[\s>+~]+/).pop() ?? ""));
      if (!subjects.length) continue;
      for (const d of (m[2] ?? "").split(";")) {
        const at = d.indexOf(":");
        if (d.slice(0, at).trim() !== "transform") continue;
        const value = d.slice(at + 1).trim();
        if (value !== "var(--ac-dialog-place)") found.push(`${path}: ${subjects.join(", ")} { transform: ${value} }`);
      }
    }
  }
  expect(found).toEqual([]);
});

test("the kit's dialog entrance and exit start and end where the dialog sits", async () => {
  const css = (await Bun.file(join(REPO, "packages/ui/src/styles/components.css")).text()).replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  for (const name of ["ac-dialog-in", "ac-dialog-out"]) {
    const block = css.match(new RegExp(`@keyframes ${name}\\s*\\{([\\s\\S]*?\\})\\s*\\}`))?.[1] ?? "";
    const transforms = [...block.matchAll(/transform:\s*([^;]+);/g)].map((m) => m[1] ?? "");
    expect(transforms.length).toBeGreaterThan(0);
    for (const t of transforms) expect(t.startsWith("var(--ac-dialog-place)")).toBe(true);
  }
});
