import { RICH_SCHEMA_SPEC } from "@dougbot/live/rich";
import { type DOMOutputSpec, type Node as PMNode, Schema } from "prosemirror-model";
import { alignOf, docParagraphAttrs, listItemAttrs, textMarks } from "../text-dom";

export { cssColorHex } from "../text-dom";

/**
 * The rich text schema as ProseMirror's (ADR 0196 §2): node and mark names and attributes come from
 * `RICH_SCHEMA_SPEC` of `@dougbot/live` (what is stored, shared with the phone and the server); only how they look
 * in the page and how pasted HTML maps onto them is added here. What a document says is checked again on the way to
 * the page (a color that isn't a hex color, a link that isn't https, http or mailto never reach the DOM), since other
 * apps and agents write the same documents.
 */

const spec = RICH_SCHEMA_SPEC;

/** The CSS of a paragraph's alignment, and the data attributes its list and level draw from (rich.css). */
export function paragraphDomAttrs(attrs: {
  align?: unknown;
  level?: unknown;
  list?: unknown;
  n?: number;
}): Record<string, string> {
  const out: Record<string, string> = { class: "rt-p", ...docParagraphAttrs(attrs) };
  if (attrs.n !== undefined) out["data-n"] = String(attrs.n);
  return out;
}

export const richSchema = new Schema({
  nodes: {
    doc: { ...spec.nodes.doc },
    paragraph: {
      ...spec.nodes.paragraph,
      parseDOM: [
        { tag: "li", getAttrs: (el) => listItemAttrs(el, el.parentElement) },
        { tag: "p", getAttrs: (el) => ({ align: alignOf(el) }) },
        { tag: "h1,h2,h3,h4,h5,h6,blockquote,div", getAttrs: (el) => ({ align: alignOf(el) }) },
      ],
      toDOM: (node: PMNode): DOMOutputSpec => ["p", paragraphDomAttrs(node.attrs), 0],
    },
    text: { ...spec.nodes.text },
    hard_break: {
      ...spec.nodes.hard_break,
      parseDOM: [{ tag: "br" }],
      toDOM: (): DOMOutputSpec => ["br"],
    },
  },
  marks: textMarks(spec.marks, ["#000000", "#000", "#ffffff", "#fff"]),
});

/**
 * The number each ordered item shows, by paragraph (null for others): items of one list count up at their level,
 * deeper items between them don't break the count, and anything else at that level or above starts it again.
 */
export function listNumbers(paragraphs: readonly { list?: unknown; level?: unknown }[]): (number | null)[] {
  const counts: number[] = [];
  return paragraphs.map((p) => {
    const level = typeof p.level === "number" ? Math.max(0, Math.floor(p.level)) : 0;
    // Everything deeper than this paragraph restarts.
    counts.length = Math.min(counts.length, level + 1);
    if (p.list !== "ordered") {
      counts.length = Math.min(counts.length, level);
      return null;
    }
    while (counts.length <= level) counts.push(0);
    counts[level] = (counts[level] ?? 0) + 1;
    return counts[level] ?? 1;
  });
}
