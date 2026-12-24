import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";
import { costlyHas } from "./has-cost";

const ROOT = join(import.meta.dir, "../../..");

describe("a `:has()` never restyles the whole page", () => {
  const at = (css: string) => costlyHas(css, "x.css").length;

  test("what costs, and the same said cheaply", () => {
    // Asked of the parent, drawn on "anything in it": every element under the parent, at every change.
    expect(at(".row:has(> .poster) > * { flex: 1 }")).toBe(1);
    expect(at(".row:has(> .poster) > :first-child { flex: 1 }")).toBe(1);
    expect(at(".row:has(> .poster) > :not(.poster) { flex: 1 }")).toBe(1);
    expect(at(".row:has(> .poster) .name > span { flex: 1 }")).toBe(1);
    expect(at(".row:not(:has(> .poster)) > .ac-btn { flex: 1 }")).toBe(1);
    expect(at("@media (width < 640px) { .row:has(> .poster) > .ac-icon { flex: 1 } }")).toBe(1);
    // Its neighbours with no name: each of them whole, with everything under it.
    expect(at(".row > .poster:has(img) + * { flex: 1 }")).toBe(1);
    expect(at(".row > .poster:has(img) ~ :not(.name) { flex: 1 }")).toBe(1);
    expect(at(".row > :is(.poster, :has(.poster) ~ *) { flex: 1 }")).toBe(1);
    // Asked of what it draws, a class of its own, its neighbour, or a value handed down.
    expect(at(".row > :is(.poster, .poster ~ *, :has(~ .poster)) { flex: 1 }")).toBe(0);
    expect(at(".row:has(> .poster) > .row__name::before { flex: 1 }")).toBe(0);
    expect(at(".row > .poster:has(img) + :where([class]) { flex: 1 }")).toBe(0);
    expect(at(".row:has(> .poster) { --row-flex: 1 } .row > * { flex: var(--row-flex, none) }")).toBe(0);
  });

  test("no stylesheet of the app or the kit has one", async () => {
    const found: string[] = [];
    for (const dir of ["apps/web/src", "packages/ui/src"])
      for await (const file of new Glob("**/*.css").scan(join(ROOT, dir))) {
        const css = await Bun.file(join(ROOT, dir, file)).text();
        for (const { line } of costlyHas(css, file)) found.push(`${dir}/${file}:${line}`);
      }
    // Say it as the test above does: asked of the element drawn, of its neighbour, or handed down as a custom property.
    expect(found).toEqual([]);
  });
});
