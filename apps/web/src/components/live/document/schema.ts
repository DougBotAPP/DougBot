import { DOC_MAX_HEADING, DOC_SCHEMA_SPEC } from "@dougbot/live/document";
import {
  type DOMOutputSpec,
  type MarkType,
  type NodeType,
  type Node as PMNode,
  Schema,
  type TagParseRule,
} from "prosemirror-model";
import { alignOf, docParagraphAttrs, listItemAttrs, textMarks } from "../text-dom";

export { docParagraphAttrs };

/**
 * The document schema as ProseMirror's (ADR 0200): node and mark names and attributes come from `DOC_SCHEMA_SPEC` of
 * `@dougbot/live` (what is stored, read and written the same way by the phone and the server); only how they
 * look on the page and how pasted HTML maps onto them is added here. A block's `id` never goes to the page nor comes
 * back from a paste: pasted blocks are new blocks and get their own (`blockIds`). What a document says is checked again
 * on the way to the page (a color that isn't a hex color, a link that isn't https, http or mailto never reach the DOM),
 * since agents and other apps write the same documents.
 */

const spec = DOC_SCHEMA_SPEC;

const { bold, italic, underline, strike, color, link } = textMarks(spec.marks, ["#000000", "#ffffff"]);

/**
 * An element holds blocks of its own (a pasted `<li><p>…</p></li>`): it isn't one paragraph. A list inside an item
 * doesn't count: ProseMirror closes the item's paragraph there and the inner items follow at their own level.
 */
const holdsBlocks = (el: HTMLElement) =>
  [...el.children].some((c) => /^(P|DIV|H[1-6]|BLOCKQUOTE|PRE|TABLE|FIGURE)$/.test(c.tagName));

/** A heading's level on the page: the document's title is the page's `h1`, so a level 1 heading is an `h2`. */
export const headingTag = (level: unknown) =>
  `h${Math.min(DOC_MAX_HEADING, Math.max(1, typeof level === "number" ? Math.floor(level) : 1)) + 1}`;

const headingRules: TagParseRule[] = [
  // Copied from a document: its own level, kept.
  {
    tag: "h2[data-level], h3[data-level], h4[data-level]",
    priority: 60,
    getAttrs: (el) => {
      const level = Number((el as HTMLElement).dataset.level);
      return level >= 1 && level <= DOC_MAX_HEADING ? { level, align: alignOf(el) } : false;
    },
  },
  ...[1, 2, 3, 4, 5, 6].map(
    (n): TagParseRule => ({
      tag: `h${n}`,
      getAttrs: (el) => ({ level: Math.min(DOC_MAX_HEADING, n), align: alignOf(el) }),
    }),
  ),
];

/** A code block's language, from what the page or the pasted HTML says ("language-ts", `data-language`). */
function languageOf(el: HTMLElement): string | null {
  const code = el.querySelector("code");
  const named =
    el.dataset.language ?? code?.dataset.language ?? /(?:^|\s)language-([\w+#.-]+)/.exec(code?.className ?? "")?.[1];
  return named && /^[a-z0-9_+#.-]{1,40}$/i.test(named) ? named : null;
}

/** A picture's width as a fraction of the page (0.1..1), or null for its natural size. */
export function widthFraction(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(1, Math.max(0.1, n)) : null;
}

export const docSchema = new Schema({
  nodes: {
    doc: { ...spec.nodes.doc },
    paragraph: {
      ...spec.nodes.paragraph,
      parseDOM: [
        { tag: "li", getAttrs: (el) => (holdsBlocks(el) ? false : listItemAttrs(el)) },
        {
          tag: "li > p, li > div",
          priority: 60,
          getAttrs: (el) => listItemAttrs(el.parentElement ?? el),
        },
        { tag: "p", getAttrs: (el) => ({ align: alignOf(el) }) },
        {
          tag: "div",
          getAttrs: (el) => (holdsBlocks(el) ? false : { align: alignOf(el) }),
        },
      ],
      toDOM: (node: PMNode): DOMOutputSpec => ["p", docParagraphAttrs(node.attrs), 0],
    },
    heading: {
      ...spec.nodes.heading,
      parseDOM: headingRules,
      toDOM: (node: PMNode): DOMOutputSpec => {
        const attrs: Record<string, string> = { "data-level": String(node.attrs.level ?? 1) };
        const align = docParagraphAttrs({ align: node.attrs.align }).style;
        if (align) attrs.style = align;
        return [headingTag(node.attrs.level), attrs, 0];
      },
    },
    blockquote: {
      ...spec.nodes.blockquote,
      parseDOM: [{ tag: "blockquote" }],
      toDOM: (): DOMOutputSpec => ["blockquote", 0],
    },
    code_block: {
      ...spec.nodes.code_block,
      parseDOM: [
        { tag: "pre", preserveWhitespace: "full", getAttrs: (el) => ({ language: languageOf(el as HTMLElement) }) },
      ],
      toDOM: (node: PMNode): DOMOutputSpec => {
        const language = typeof node.attrs.language === "string" ? node.attrs.language : null;
        return [
          "pre",
          { class: "md__code lf-doc__code", ...(language ? { "data-language": language } : {}) },
          ["code", 0],
        ];
      },
    },
    horizontal_rule: {
      ...spec.nodes.horizontal_rule,
      parseDOM: [{ tag: "hr" }],
      toDOM: (): DOMOutputSpec => ["hr"],
    },
    image: {
      ...spec.nodes.image,
      // Only a picture copied from a document: its picture is one of a file's (`data-asset`); a picture from a web
      // page has no place to live here (an image file pasted or dropped is uploaded instead).
      parseDOM: [
        {
          tag: "img[data-asset]",
          getAttrs: (el) => {
            const img = el as HTMLElement;
            const asset = img.dataset.asset;
            if (!asset || !/^[0-9a-z_-]{1,64}$/i.test(asset)) return false;
            return { asset, alt: img.getAttribute("alt") || null, width: widthFraction(img.dataset.width) };
          },
        },
      ],
      // What a copy carries (the page draws a picture with its own view, `ImageView`).
      toDOM: (node: PMNode): DOMOutputSpec => [
        "img",
        {
          "data-asset": String(node.attrs.asset ?? ""),
          ...(node.attrs.alt ? { alt: String(node.attrs.alt) } : {}),
          ...(widthFraction(node.attrs.width) ? { "data-width": String(widthFraction(node.attrs.width)) } : {}),
        },
      ],
    },
    table: {
      ...spec.nodes.table,
      parseDOM: [
        {
          tag: "table",
          getAttrs: (el) => {
            const table = el as HTMLTableElement;
            const first = table.rows[0];
            const header = !!table.tHead || (!!first && [...first.cells].every((c) => c.tagName === "TH"));
            return { header: header || null };
          },
        },
      ],
      toDOM: (node: PMNode): DOMOutputSpec => [
        "div",
        { class: "md__table lf-doc__table" },
        ["table", node.attrs.header ? { "data-header": "true" } : {}, ["tbody", 0]],
      ],
    },
    table_row: {
      ...spec.nodes.table_row,
      parseDOM: [{ tag: "tr" }],
      toDOM: (): DOMOutputSpec => ["tr", 0],
    },
    table_cell: {
      ...spec.nodes.table_cell,
      parseDOM: [{ tag: "td" }, { tag: "th" }],
      toDOM: (): DOMOutputSpec => ["td", 0],
    },
    text: { ...spec.nodes.text },
    hard_break: {
      ...spec.nodes.hard_break,
      // A line break becomes a new line in code and back (ProseMirror's `setBlockType`).
      linebreakReplacement: true,
      parseDOM: [{ tag: "br" }],
      toDOM: (): DOMOutputSpec => ["br"],
    },
  },
  marks: {
    bold,
    italic,
    underline,
    strike,
    code: {
      ...spec.marks.code,
      parseDOM: [{ tag: "code" }],
      toDOM: (): DOMOutputSpec => ["code", 0],
    },
    color,
    link,
  },
});

/** The schema's node types, typed (every one exists: they come from `DOC_SCHEMA_SPEC`). */
export const N = docSchema.nodes as Record<keyof typeof spec.nodes, NodeType>;
/** The schema's mark types. */
export const M = docSchema.marks as Record<keyof typeof spec.marks, MarkType>;
