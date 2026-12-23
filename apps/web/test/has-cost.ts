import { type Selector, type SelectorComponent, transform } from "lightningcss";

/**
 * What a `:has()` costs. When something enters or leaves the page, the browser looks at every ancestor a `:has()` was
 * asked of and restyles what the rule draws. Asked of the element the rule draws (`.card:has(> .foot) { … }`), that
 * is the element alone. Asked of something above it (`.card:has(> .foot) > * { … }`), Chrome keeps one list for the
 * whole page of what any such rule draws, and restyles everything under the ancestor that is on the list: one rule
 * that ends in `*`, `:first-child`, `:not(.x)` or a bare tag puts every element there, and one that ends in a class
 * the whole kit shares (an icon, a button) puts hundreds. Two dozen such rules made each change of conversation
 * restyle the page four times over.
 */

/** Classes on dozens of elements of any screen: never what a rule draws from a `:has()` above it. */
export const SHARED_CLASSES = new Set([
  "ac-icon",
  "ac-btn",
  "ac-avatar",
  "ac-chip",
  "ac-link",
  "ac-msg",
  "lab-side__row",
]);

/** Tags a page has one or a few of. Any other (`span`, `b`, `svg`, `li`) is on hundreds of elements. */
const RARE_TAGS = new Set(["body", "dt", "td", "article", "video", "table"]);

const HAS = "has";
/** The selectors inside a functional pseudo-class. */
const inner = (c: SelectorComponent): Selector[] => {
  const s = (c as { selectors?: unknown }).selectors;
  return Array.isArray(s) ? (s as Selector[]) : [];
};
const isPseudo = (c: SelectorComponent, kind: string) => c.type === "pseudo-class" && c.kind === kind;
const holdsHas = (c: SelectorComponent): boolean =>
  isPseudo(c, HAS) || (!isPseudo(c, HAS) && inner(c).some((s) => s.some(holdsHas)));

/** A selector's compounds, left to right. */
function compounds(sel: Selector): SelectorComponent[][] {
  const out: SelectorComponent[][] = [[]];
  for (const c of sel) {
    // `::before` hangs from its element by a combinator of its own: the same compound.
    if (c.type === "combinator" && c.value !== "pseudo-element") out.push([]);
    else if (c.type !== "combinator") out.at(-1)?.push(c);
  }
  return out;
}

/** Whether a compound is found by a name of its own: a class few elements wear, an id, an attribute. */
function narrow(compound: SelectorComponent[]): boolean {
  return compound.some((c) => {
    if (c.type === "class") return !SHARED_CLASSES.has(c.name);
    if (c.type === "type") return RARE_TAGS.has(c.name);
    if (c.type === "id" || (c.type === "attribute" && c.name !== "class")) return true;
    if (isPseudo(c, "is") || isPseudo(c, "where") || isPseudo(c, "any"))
      return inner(c).every((s) => narrow(compounds(s).at(-1) ?? []));
    return false;
  });
}

/** Whether a compound names what it finds in any way: a class, a tag, an id, an attribute. */
function named(compound: SelectorComponent[]): boolean {
  return compound.some((c) => {
    if (c.type === "class" || c.type === "type" || c.type === "id" || c.type === "attribute") return true;
    if (isPseudo(c, "is") || isPseudo(c, "where") || isPseudo(c, "any"))
      return inner(c).every((s) => named(compounds(s).at(-1) ?? []));
    return false;
  });
}

/** Whether a selector asks a `:has()` above what it draws, and draws something broad. */
function costly(sel: Selector): boolean {
  const parts = compounds(sel);
  const last = parts.length - 1;
  // One of a list it is asked to be (`:is(.a, :has(.b) ~ *)`): as if written on its own.
  if (parts[last]?.some((c) => !isPseudo(c, HAS) && inner(c).some(costly))) return true;
  const holder = parts.findLastIndex((p, i) => i < last && p.some(holdsHas));
  const drawn = parts[last] ?? [];
  if (holder < 0 || narrow(drawn)) return false;
  // Drawn right beside what the `:has()` is asked of (`.a:has(…) + .b`): its neighbours alone. Said with no name at all
  // (`+ *`, `~ :not(.b)`), Chrome restyles every neighbour with everything under it.
  const steps = sel.flatMap((c) => (c.type === "combinator" && c.value !== "pseudo-element" ? [c.value] : []));
  return !(holder === last - 1 && /sibling/.test(String(steps.at(-1))) && named(drawn));
}

/** The rules of a stylesheet that ask a `:has()` of something above what they draw, and draw something broad. */
export function costlyHas(css: string, filename: string): { line: number }[] {
  const found: { line: number }[] = [];
  transform({
    filename,
    code: Buffer.from(css),
    visitor: {
      Rule: {
        style(rule) {
          if (rule.value.selectors.some(costly)) found.push({ line: rule.value.loc.line + 1 });
        },
      },
    },
  });
  return found;
}
