/**
 * What of the messages a selection holds, as text to quote (docs/adr/doug-0232-quote-a-passage.md): only the selected
 * words, one passage per message, each block on lines of its own. The browser's own `toString()` runs table cells and
 * list items together, loses their marks and brings the cards' buttons along.
 */

/** A message's words, as the Markdown renderer draws them (`lib/markdown.tsx`). */
const WORDS = ".md--message";
/** What stands on the words without being said: faces, icons, a card's own bar, notes for screen readers. */
const NOT_SAID =
  "[aria-hidden='true'], .ac-visually-hidden, svg, style, .code-card__top, .table-card__top, .table-card__more, [role='dialog']";
const TEXT_BLOCK = "p, li, blockquote, summary, td, th, h1, h2, h3, h4, h5, h6";

const VIEW = ".shell__main--chat";
const elementOf = (node: Node | null): Element | null =>
  node instanceof Element ? node : (node?.parentElement ?? null);

/** The conversation (`ChannelView`'s root) a place in the page is in: a thread's panel is one, its channel another. */
export const conversationOf = (node: Node | null): Element | null => elementOf(node)?.closest(VIEW) ?? null;

/** The part of a text node the range holds. */
function sliceOf(node: Text, range: Range): string {
  const text = node.data;
  const from = node === range.startContainer ? range.startOffset : 0;
  const to = node === range.endContainer ? range.endOffset : text.length;
  return text.slice(from, to);
}

/** A block's selected words on their lines, spaces as the page shows them. */
function inlineOf(node: Node, range: Range): string {
  if (!range.intersectsNode(node)) return "";
  if (node instanceof Text) return sliceOf(node, range);
  if (!(node instanceof Element)) return "";
  if (node.matches(NOT_SAID)) return "";
  if (node.tagName === "BR") return "\n";
  if (node.tagName === "BUTTON" && !node.parentElement?.closest(TEXT_BLOCK)) return "";
  // A link's pill reads as a short name: whole in the selection, its address goes, as a copy takes it.
  if (node.matches("a.link-pill")) {
    const words = childrenOf(node, range);
    return words === node.textContent ? (node.getAttribute("href") ?? words) : words;
  }
  return childrenOf(node, range);
}
const childrenOf = (node: Node, range: Range) =>
  Array.from(node.childNodes, (child) => inlineOf(child, range)).join("");

const lineOf = (node: Node, range: Range) => inlineOf(node, range).replace(/\s+/g, " ").trim();

/** The range starts inside this block's words: past its beginning, so its mark ("-", "2.") was left out. */
function cutAtStart(block: Element, range: Range): boolean {
  if (!block.contains(range.startContainer)) return false;
  const before = range.cloneRange();
  before.selectNodeContents(block);
  before.setEnd(range.startContainer, range.startOffset);
  return before.toString().trim() !== "";
}

function listOf(list: Element, range: Range): string {
  const items = Array.from(list.children).filter((el) => el.tagName === "LI");
  const first = list.tagName === "OL" ? Number(list.getAttribute("start") ?? 1) : null;
  const picked = items
    .map((item, i) => {
      const task = item.classList.contains("md__task") ? (item.hasAttribute("data-done") ? "[x] " : "[ ] ") : "";
      return { item, mark: `${first === null ? "-" : `${first + i}.`} ${task}`, text: inlineOf(item, range).trim() };
    })
    .filter((it) => it.text);
  // Words from one item alone are those words, not a list of one.
  if (picked.length === 1) return picked[0]?.text ?? "";
  return picked.map((it) => (cutAtStart(it.item, range) ? it.text : it.mark + it.text)).join("\n");
}

function tableOf(table: Element, range: Range): string {
  return Array.from(table.querySelectorAll("tr"))
    .map((row) =>
      Array.from(row.children, (cell) => lineOf(cell, range))
        .filter(Boolean)
        .join(" · "),
    )
    .filter(Boolean)
    .join("\n");
}

/** Code keeps its indent and its marks as written: each line is inline code, which a quote can hold. */
const codeOf = (code: Element, range: Range) =>
  inlineOf(code, range)
    .split("\n")
    .map((line) => (line.trim() && !line.includes("`") ? `\`${line}\`` : line))
    .join("\n");

/** The blocks under `root` the range holds, in order. */
function blocksOf(root: Element, range: Range): string[] {
  const out: string[] = [];
  // Words with no block of their own around them.
  let loose = "";
  const flush = () => {
    out.push(loose);
    loose = "";
  };
  for (const node of Array.from(root.childNodes)) {
    if (!range.intersectsNode(node)) continue;
    if (!(node instanceof Element)) {
      loose += inlineOf(node, range);
      continue;
    }
    if (node.matches(NOT_SAID)) continue;
    const table = node.matches("table") ? node : node.querySelector("table");
    const code = node.matches("pre") ? node : node.querySelector("pre");
    if (node.matches("ul, ol")) out.push(listOf(node, range));
    else if (table) out.push(tableOf(table, range));
    else if (code && !node.matches("details")) out.push(codeOf(code, range));
    else if (node.matches(TEXT_BLOCK)) out.push(inlineOf(node, range));
    else if (node.matches("div, section, details, figure, aside")) out.push(...blocksOf(node, range));
    else {
      loose += inlineOf(node, range);
      continue;
    }
    if (loose) out.splice(-1, 0, loose);
    loose = "";
  }
  if (loose) flush();
  return out.map((text) => text.replace(/^\n+|\s+$/g, "")).filter((text) => text.trim());
}

/**
 * The passages a selection holds in one conversation, in order: one for each message it touches, so a selection over
 * two messages is two quotes and never brings names, times or buttons between them. Empty with nothing selected, or
 * when the selection began in another conversation.
 */
export function selectedPassages(view: Element, selection: Selection | null): string[] {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return [];
  if (conversationOf(selection.anchorNode) !== view) return [];
  const range = selection.getRangeAt(0);
  const single = elementOf(range.commonAncestorContainer)?.closest(WORDS);
  if (single) {
    if (conversationOf(single) !== view) return [];
    const text = blocksOf(single, range).join("\n\n").trim();
    return text ? [text] : [];
  }
  const out: string[] = [];
  for (const words of view.querySelectorAll(WORDS)) {
    if (!range.intersectsNode(words) || conversationOf(words) !== view) continue;
    const text = blocksOf(words, range).join("\n\n").trim();
    if (text) out.push(text);
  }
  return out;
}
