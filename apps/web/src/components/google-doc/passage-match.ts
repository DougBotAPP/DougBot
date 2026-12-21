import type { GoogleDocPassages } from "@dougbot/client";

// Map normalized characters back to UTF-16 offsets, including both units of a surrogate pair.
// Marker differences only count at line starts. Preserve intervening punctuation and exact case.
function folded(raw: string) {
  const offsets: number[] = [];
  const chars: string[] = [];
  const marker = /[^\S\r\n]*(?:[•◦▪●‣⁃·*–—-]|\d+[.)]|[A-Za-z][.)])[^\S\r\n]+/y;
  for (let i = 0; i < raw.length; i++) {
    if (!i || raw[i - 1] === "\n" || raw[i - 1] === "\r") {
      marker.lastIndex = i;
      if (marker.test(raw)) i = marker.lastIndex;
    }
    const c = raw[i];
    if (!c) break;
    if (/\s/.test(c)) {
      if (!chars.length || chars.at(-1) === " ") continue;
      chars.push(" ");
    } else chars.push(/[“”„‟]/.test(c) ? '"' : /[‘’‚‛]/.test(c) ? "'" : c);
    offsets.push(i);
  }
  return { text: chars.join("").trimEnd(), offsets };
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
      const { text, offsets } = folded(block.text);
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
