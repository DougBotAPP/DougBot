import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";
import { type Selector, type SelectorComponent, transform } from "lightningcss";

const ROOT = join(import.meta.dir, "../../..");

/**
 * Top-level ancestors of the conversation stream. Attaching `:has(...)` to any of these marks the whole shell subtree
 * with Blink's `AncestorsOrAncestorSiblingsAffectedByHas`, turning every streaming token inside `.channel__body` into
 * a full-tree `Recalculate Style`. Use explicit `data-*` attributes instead (see `lib/dom-flag.ts`).
 */
const ANCESTOR_TAGS = new Set(["html", "body"]);
const ANCESTOR_CLASSES = new Set([
  "shell",
  "shell__work",
  "shell__pages",
  "shell__main",
  "shell__main--chat",
  "channel__body",
  "channel__col",
]);
const FORBIDDEN_HAS_REFS = new Set(["shell", "shell__main", "shell__main--chat", "channel__body", "page-split"]);

const inner = (c: SelectorComponent): Selector[] => {
  const s = (c as { selectors?: unknown }).selectors;
  return Array.isArray(s) ? (s as Selector[]) : [];
};
const isPseudo = (c: SelectorComponent, kind: string) => c.type === "pseudo-class" && c.kind === kind;
const holdsHas = (c: SelectorComponent): boolean =>
  isPseudo(c, "has") || (!isPseudo(c, "has") && inner(c).some((s) => s.some(holdsHas)));

function compounds(sel: Selector): SelectorComponent[][] {
  const out: SelectorComponent[][] = [[]];
  for (const c of sel) {
    if (c.type === "combinator" && c.value !== "pseudo-element") out.push([]);
    else if (c.type !== "combinator") out.at(-1)?.push(c);
  }
  return out;
}

function ancestorName(comp: SelectorComponent[]): string | null {
  for (const c of comp) {
    if (c.type === "type" && ANCESTOR_TAGS.has(c.name)) return c.name;
    if (c.type === "class" && ANCESTOR_CLASSES.has(c.name)) return `.${c.name}`;
    if (isPseudo(c, "root")) return ":root";
    if (isPseudo(c, "is") || isPseudo(c, "where")) {
      for (const s of inner(c)) {
        for (const p of compounds(s)) {
          const hit = ancestorName(p);
          if (hit) return hit;
        }
      }
    }
  }
  return null;
}

function referencesForbiddenClass(sel: Selector): boolean {
  for (const c of sel) {
    if (c.type === "class" && FORBIDDEN_HAS_REFS.has(c.name)) return true;
    for (const nested of inner(c)) {
      if (referencesForbiddenClass(nested)) return true;
    }
  }
  return false;
}

function ancestorHasHits(sel: Selector): string[] {
  const hits: string[] = [];
  for (const comp of compounds(sel)) {
    if (!comp.some(holdsHas)) continue;
    const anc = ancestorName(comp);
    if (anc) hits.push(anc);
    for (const c of comp) {
      if (isPseudo(c, "is") || isPseudo(c, "where") || isPseudo(c, "not")) {
        for (const s of inner(c)) hits.push(...ancestorHasHits(s));
      }
      if (isPseudo(c, "has") && !anc && inner(c).some(referencesForbiddenClass)) {
        hits.push(":has(ancestor-ref)");
      }
    }
  }
  return [...new Set(hits)];
}

function findAncestorHas(css: string, filename: string): string[] {
  const found: string[] = [];
  transform({
    filename,
    code: Buffer.from(css),
    visitor: {
      Rule: {
        style(rule) {
          const hits = new Set<string>();
          for (const sel of rule.value.selectors) {
            for (const h of ancestorHasHits(sel)) hits.add(h);
          }
          if (hits.size > 0) found.push(`${filename}:${rule.value.loc.line + 1} [${[...hits].join(", ")}]`);
        },
      },
    },
  });
  return found;
}

describe("no top-level ancestor `:has()` selectors in app or UI CSS", () => {
  test("detector catches ancestor `:has()` patterns and allows component-local `:has()`", () => {
    expect(findAncestorHas("html:has(.shell) { overflow: hidden }", "a.css")).toHaveLength(1);
    expect(findAncestorHas("body:has(.vd-tabbar) .ac-toasts { bottom: 88px }", "a.css")).toHaveLength(1);
    expect(findAncestorHas(".shell:has(.layout-editor) > .side-resize::before { opacity: 1 }", "a.css")).toHaveLength(
      1,
    );
    expect(
      findAncestorHas(".shell__pages:has(.shell__main--chat > .channel__body) { border: 0 }", "a.css"),
    ).toHaveLength(1);
    expect(findAncestorHas(".shell__main:has(.page-split) { display: flex }", "a.css")).toHaveLength(1);
    expect(
      findAncestorHas(".shell__main--chat:has(> .channel__body > .dm-side) { display: grid }", "a.css"),
    ).toHaveLength(1);
    expect(
      findAncestorHas(".shell__main--chat > :has(~ .channel__body > .dm-side) { grid-column: 1 }", "a.css"),
    ).toHaveLength(1);
    expect(
      findAncestorHas(".shell__main:not(.shell__main--chat) :has(.page-split) { display: flex }", "a.css"),
    ).toHaveLength(1);
    // Component-local `:has()` on leaves does not mark root shell ancestors.
    expect(findAncestorHas(".ac-chip:has(> .ac-icon:first-child) { padding-left: 6px }", "a.css")).toEqual([]);
    expect(findAncestorHas(".ac-msg:has(> .ac-msg__reply) { gap: 4px }", "a.css")).toEqual([]);
  });

  test("zero stylesheets under packages/ui/src or apps/web/src attach `:has()` to shell ancestors", async () => {
    const violations: string[] = [];
    for (const dir of ["packages/ui/src", "apps/web/src"]) {
      for await (const file of new Glob("**/*.css").scan(join(ROOT, dir))) {
        const css = await Bun.file(join(ROOT, dir, file)).text();
        violations.push(...findAncestorHas(css, `${dir}/${file}`));
      }
    }
    expect(violations).toEqual([]);
  });
});
