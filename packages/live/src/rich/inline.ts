import type { DocRun } from "../document/types";

type Marks = Omit<DocRun, "text">;

const isSpace = (ch: string | undefined) => ch === undefined || /\s/.test(ch);

/** Where an underscore may open or close a mark: next to a space, punctuation or the edge (never inside snake_case). */
export const isWordEdge = (ch: string | undefined) => ch === undefined || /[\s.,;:!?()[\]{}"'“”‘’-]/.test(ch);

export function openingAt(src: string, i: number): string {
  const pair = pairAt(src, i);
  return pair && !isSpace(src[i + pair.length]) && (!pair.startsWith("_") || isWordEdge(src[i - 1])) ? pair : "";
}

function pairAt(src: string, i: number): string {
  const ch = src[i];
  if ((ch === "*" || ch === "_" || ch === "~") && src[i + 1] === ch) return ch + ch;
  return ch === "*" || ch === "_" ? ch : "";
}

export function pairMarks(pair: string, marks: Marks): Marks {
  if (pair === "**" || pair === "__") return { ...marks, bold: true };
  if (pair === "~~") return { ...marks, strike: true };
  return { ...marks, italic: true };
}

export function escapeText(text: string, document = true): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (
      ch === "\\" ||
      ch === "*" ||
      ch === "~" ||
      ch === "[" ||
      ch === "]" ||
      (document && (ch === "`" || ch === "<"))
    ) {
      out += `\\${ch}`;
    } else if (ch === "_" && (isWordEdge(text[i - 1]) || isWordEdge(text[i + 1]))) out += "\\_";
    else out += ch;
  }
  return out;
}

/** Match at one candidate after dialect-specific escapes and code spans have been skipped. */
export function closeAt(src: string, j: number, delim: string): number {
  if (!src.startsWith(delim, j) || isSpace(src[j - 1])) return -1;
  // "***both***": the bold closes on the last two stars, leaving the italic's inside it.
  if (delim === "**" && src[j + 2] === "*") return j + 1;
  if (delim.startsWith("_") && !isWordEdge(src[j + delim.length])) return -1;
  return j;
}
