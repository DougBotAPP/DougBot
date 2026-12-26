import {
  isRichColor,
  isRichHref,
  RICH_MAX_LEVEL,
  type RichAlign,
  type RichList,
  type RichMarkName,
} from "@dougbot/live/rich";
import type { MarkSpec } from "prosemirror-model";

const ALIGN_OF: Record<string, RichAlign> = {
  left: "left",
  center: "center",
  right: "right",
  start: "left",
  end: "right",
};

export function alignOf(el: HTMLElement): RichAlign | null {
  return ALIGN_OF[el.style.textAlign] ?? null;
}

const levelOf = (value: unknown) =>
  typeof value === "number" ? Math.min(RICH_MAX_LEVEL, Math.max(0, Math.floor(value))) : 0;

/** A paragraph's alignment as CSS, its list and level as data attributes. */
export function docParagraphAttrs(attrs: { align?: unknown; level?: unknown; list?: unknown }): Record<string, string> {
  const out: Record<string, string> = {};
  if (attrs.align === "left" || attrs.align === "center" || attrs.align === "right") {
    out.style = `text-align: ${attrs.align}`;
  }
  const level = levelOf(attrs.level);
  if (level > 0) out["data-level"] = String(level);
  if (attrs.list === "bullet" || attrs.list === "ordered") out["data-list"] = attrs.list;
  return out;
}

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

/** A pasted list item: its list from the list around it, its level from how deep that list sits. */
export function listItemAttrs(
  el: HTMLElement,
  start: HTMLElement | null = el,
): { list: RichList; level: number; align: RichAlign | null } {
  let depth = 0;
  let list: RichList = "bullet";
  for (let up = start; up; up = up.parentElement) {
    if (up.tagName === "UL" || up.tagName === "OL") {
      if (!depth) list = up.tagName === "OL" ? "ordered" : "bullet";
      depth++;
    }
  }
  return { list, level: levelOf(depth - 1), align: alignOf(el) };
}

/** `rgb(…)` or `#…` as "#rrggbb", or null (what a pasted color span may carry). */
export function cssColorHex(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (isRichColor(text)) return text;
  const rgb = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(text);
  if (!rgb) return null;
  const alpha = rgb[4];
  if (alpha !== undefined && Number.parseFloat(alpha) === 0) return null;
  const hex = [rgb[1], rgb[2], rgb[3]].map((n) => Math.min(255, Number(n)).toString(16).padStart(2, "0")).join("");
  return `#${hex}`;
}

/** Build fresh rules for each schema, using its own stored attributes and the colors it ignores on paste. */
export function textMarks(
  marks: Record<RichMarkName, MarkSpec>,
  themeColors: readonly string[],
): Record<RichMarkName, MarkSpec> {
  return {
    bold: {
      ...marks.bold,
      parseDOM: [
        { tag: "strong" },
        // Google Docs wraps everything in <b style="font-weight:normal">.
        { tag: "b", getAttrs: (el) => el.style.fontWeight !== "normal" && null },
        { style: "font-weight", getAttrs: (value) => /^(bold(er)?|[6-9]\d\d)$/.test(value) && null },
      ],
      toDOM: () => ["strong", 0],
    },
    italic: {
      ...marks.italic,
      parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
      toDOM: () => ["em", 0],
    },
    underline: {
      ...marks.underline,
      parseDOM: [{ tag: "u" }, { style: "text-decoration", getAttrs: (v) => v.includes("underline") && null }],
      toDOM: () => ["u", 0],
    },
    strike: {
      ...marks.strike,
      parseDOM: [
        { tag: "s" },
        { tag: "del" },
        { tag: "strike" },
        { style: "text-decoration", getAttrs: (v) => v.includes("line-through") && null },
      ],
      toDOM: () => ["s", 0],
    },
    color: {
      ...marks.color,
      parseDOM: [
        {
          style: "color",
          getAttrs: (value) => {
            const color = cssColorHex(value);
            return color && !themeColors.includes(color) ? { color } : false;
          },
        },
      ],
      toDOM: (mark) =>
        isRichColor(mark.attrs.color) ? ["span", { style: `color: ${mark.attrs.color}` }, 0] : ["span", 0],
    },
    link: {
      ...marks.link,
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (el) => {
            const href = el.getAttribute("href");
            return isRichHref(href) ? { href } : false;
          },
        },
      ],
      toDOM: (mark) =>
        isRichHref(mark.attrs.href)
          ? ["a", { href: mark.attrs.href, rel: "noopener noreferrer nofollow", target: "_blank" }, 0]
          : ["span", 0],
    },
  };
}
