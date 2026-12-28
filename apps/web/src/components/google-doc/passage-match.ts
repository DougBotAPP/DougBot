import type { GoogleDocPassages } from "@dougbot/client";

interface Folded {
  text: string;
  offsets: number[];
}

const MARKER = /[^\S\r\n]*(?:[•◦▪●‣⁃·*–—-]|\d+[.)]|[A-Za-z][.)])[^\S\r\n]+/y;
const blockCache = new WeakMap<object, { raw: string; folded: Folded }>();

/** Matches ECMAScript `\s` by UTF-16 code unit without per-character RegExp overhead. */
function isSpaceCode(code: number): boolean {
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13);
  if (code < 160) return false;
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

// Map normalized characters back to UTF-16 offsets, including both units of a surrogate pair.
// Marker differences only count at line starts. Preserve intervening punctuation and exact case.
function folded(raw: string): Folded {
  const len = raw.length;
  const offsets: number[] = [];
  const chars: string[] = [];
  let lastSpace = true;
  for (let i = 0; i < len; i++) {
    const prev = i > 0 ? raw.charCodeAt(i - 1) : 0;
    if (i === 0 || prev === 10 || prev === 13) {
      MARKER.lastIndex = i;
      if (MARKER.test(raw)) i = MARKER.lastIndex;
    }
    if (i >= len) break;
    const code = raw.charCodeAt(i);
    if (isSpaceCode(code)) {
      if (lastSpace) continue;
      chars.push(" ");
      lastSpace = true;
    } else {
      if (code >= 0x2018 && code <= 0x201f) {
        chars.push(code >= 0x201c ? '"' : "'");
      } else {
        chars.push(raw.charAt(i));
      }
      lastSpace = false;
    }
    offsets.push(i);
  }
  return { text: chars.join("").trimEnd(), offsets };
}

function foldedBlock(block: { text: string }): Folded {
  const hit = blockCache.get(block);
  if (hit && hit.raw === block.text) return hit.folded;
  const res = folded(block.text);
  blockCache.set(block, { raw: block.text, folded: res });
  return res;
}

const AROUND = 48;

// Context around a match, cut at whole words; "…" marks text left out.
function leadOf(text: string, from: number) {
  if (from <= AROUND) return text.slice(0, from);
  const start = from - AROUND - 1;
  const cut = text.slice(start, from).search(/\s/);
  if (cut < 0) return "…";
  return `…${text.slice(start + cut, from).trimStart()}`;
}

function tailOf(text: string, to: number) {
  if (text.length - to <= AROUND) return text.slice(to);
  const window = text.slice(to, to + AROUND + 1);
  const cut = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\n"), window.lastIndexOf("\t"));
  if (cut <= 0) return "…";
  return `${window.slice(0, cut).trimEnd()}…`;
}

export interface Passage {
  start: number;
  end: number;
  tabId: string | null;
  title: string;
  lead: string;
  excerpt: string;
  tail: string;
}

/** Local only. Every returned character comes from Google, never from the clipboard. */
export function passageMatches(doc: GoogleDocPassages, clipboard: string) {
  const matches: Passage[] = [];
  const needle = folded(clipboard).text;
  if (!needle) return matches;
  for (const tab of doc.tabs) {
    for (const block of tab.blocks) {
      const { text, offsets } = foldedBlock(block);
      for (let pos = text.indexOf(needle); pos >= 0; pos = text.indexOf(needle, pos + 1)) {
        const from = offsets[pos];
        const last = offsets[pos + needle.length - 1];
        if (from === undefined || last === undefined) continue;
        const to = last + 1;
        matches.push({
          tabId: tab.id,
          title: doc.tabs.length > 1 ? tab.title : "",
          start: block.start + from,
          end: block.start + to,
          lead: leadOf(block.text, from),
          excerpt: block.text.slice(from, to),
          tail: tailOf(block.text, to),
        });
      }
    }
  }
  return matches;
}
