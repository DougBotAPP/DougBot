/*
 * An agent's reply as the panel draws it: a small, safe subset of Markdown (paragraphs, lists, **bold**, *italic*,
 * `code`, fenced code, links), built as DOM nodes, never as HTML from the text. A reply's card lines (`::card[…]`,
 * docs/adr/doug-0054-rich-answers.md) are left out: the panel has no cards.
 */

const LINK = /\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]{1,2000})\)|(https?:\/\/[^\s<>()]{3,2000})/g;
const CODE_SPAN = /(`[^`\n]{1,500}`)/g;
const EMPHASIS = /(\*\*[^*\n]{1,500}\*\*|\*[^*\n]{1,500}\*|(?<![\w])_[^_\n]{1,500}_(?![\w]))/g;
const HAS_INLINE = /[`*_[]|https?:\/\//;
const HAS_EMPHASIS = /[*_]/;
const HAS_LINK = /https?:\/\//;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const EDGE_PIPES = /^\||\|$/g;
const CRLF = /\r\n/g;
const CARD_LINE = /^::(card|map|images)\[/;
const LIST_ITEM = /^\s*(?:[-*•]|\d{1,3}[.)])\s+(.*)$/;
const ORDERED_ITEM = /^\s*\d/;
const HEADING = /^#{1,6}\s+(.*)$/;

function inline(text: string, into: HTMLElement) {
  if (!text) return;
  if (!HAS_INLINE.test(text)) {
    into.append(text);
    return;
  }
  // Code spans first, then bold/italic, then links, in plain text pieces.
  if (!text.includes("`")) {
    emphasis(text, into);
    return;
  }
  const parts = text.split(CODE_SPAN);
  for (const part of parts) {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      const code = document.createElement("code");
      code.textContent = part.slice(1, -1);
      into.append(code);
      continue;
    }
    emphasis(part, into);
  }
}

function emphasis(text: string, into: HTMLElement) {
  if (!text) return;
  if (!HAS_EMPHASIS.test(text)) {
    links(text, into);
    return;
  }
  const parts = text.split(EMPHASIS);
  for (const part of parts) {
    if (part.length > 2 && part.startsWith("_") && part.endsWith("_")) {
      const i = document.createElement("em");
      links(part.slice(1, -1), i);
      into.append(i);
    } else if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      const b = document.createElement("strong");
      links(part.slice(2, -2), b);
      into.append(b);
    } else if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      const i = document.createElement("em");
      links(part.slice(1, -1), i);
      into.append(i);
    } else links(part, into);
  }
}

function links(text: string, into: HTMLElement) {
  if (!text) return;
  if (!HAS_LINK.test(text)) {
    into.append(text);
    return;
  }
  let last = 0;
  for (const m of text.matchAll(LINK)) {
    const at = m.index ?? 0;
    if (at > last) into.append(text.slice(last, at));
    const href = m[2] ?? m[3] ?? "";
    const a = document.createElement("a");
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = m[1] ?? href;
    into.append(a);
    last = at + m[0].length;
  }
  if (last < text.length) into.append(text.slice(last));
}

const isRow = (line: string) => TABLE_ROW.test(line);
const isRule = (line: string) => TABLE_RULE.test(line);
const cells = (line: string) =>
  line
    .trim()
    .replace(EDGE_PIPES, "")
    .split("|")
    .map((c) => c.trim());

export function renderMarkdown(source: string): DocumentFragment {
  const out = document.createDocumentFragment();
  const lines = (source.includes("\r") ? source.replace(CRLF, "\n") : source).split("\n");
  let list: HTMLElement | null = null;
  let para: string[] = [];
  const flush = () => {
    if (para.length) {
      const p = document.createElement("p");
      para.forEach((l, i) => {
        if (i) p.append(document.createElement("br"));
        inline(l, p);
      });
      out.append(p);
      para = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (CARD_LINE.test(line.trim())) continue;
    if (line.trim().startsWith("```")) {
      flush();
      list = null;
      const code: string[] = [];
      for (i++; i < lines.length && !(lines[i] ?? "").trim().startsWith("```"); i++) code.push(lines[i] ?? "");
      const pre = document.createElement("pre");
      pre.tabIndex = 0;
      pre.textContent = code.join("\n");
      out.append(pre);
      continue;
    }
    if (isRow(line) && isRule(lines[i + 1] ?? "")) {
      flush();
      list = null;
      const table = document.createElement("table");
      const head = document.createElement("tr");
      for (const cell of cells(line)) {
        const th = document.createElement("th");
        inline(cell, th);
        head.append(th);
      }
      table.append(head);
      for (i += 2; i < lines.length && isRow(lines[i] ?? ""); i++) {
        const tr = document.createElement("tr");
        for (const cell of cells(lines[i] ?? "")) {
          const td = document.createElement("td");
          inline(cell, td);
          tr.append(td);
        }
        table.append(tr);
      }
      i--;
      const wrap = document.createElement("div");
      wrap.className = "md-table";
      wrap.tabIndex = 0;
      wrap.append(table);
      out.append(wrap);
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      flush();
      const ordered = ORDERED_ITEM.test(line);
      if (!list || (list.tagName === "OL") !== ordered) {
        list = document.createElement(ordered ? "ol" : "ul");
        out.append(list);
      }
      const li = document.createElement("li");
      inline(item[1] ?? "", li);
      list.append(li);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      list = null;
      const h = document.createElement("p");
      const b = document.createElement("strong");
      inline(heading[1] ?? "", b);
      h.append(b);
      out.append(h);
      continue;
    }
    if (!line.trim()) {
      flush();
      list = null;
      continue;
    }
    list = null;
    para.push(line);
  }
  flush();
  return out;
}
