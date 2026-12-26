import { RICH_SCHEMA_SPEC } from "@dougbot/live/rich";
import { type DOMOutputSpec, type Node as PMNode, Schema } from "prosemirror-model";
import { alignOf, listItemAttrs, paragraphDomAttrs, textMarks } from "../text-dom";

export { cssColorHex, listNumbers, paragraphDomAttrs } from "../text-dom";

/**
 * The rich text schema as ProseMirror's (ADR 0196 §2): node and mark names and attributes come from
 * `RICH_SCHEMA_SPEC` of `@dougbot/live` (what is stored, shared with the phone and the server); only how they look
 * in the page and how pasted HTML maps onto them is added here. What a document says is checked again on the way to
 * the page (a color that isn't a hex color, a link that isn't https, http or mailto never reach the DOM), since other
 * apps and agents write the same documents.
 */

const spec = RICH_SCHEMA_SPEC;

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
