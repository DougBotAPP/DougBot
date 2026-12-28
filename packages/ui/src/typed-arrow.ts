/**
 * Doug: "->" typed in the composer becomes "→" as the ">" lands, the way a writing app does it.
 * Only for a keystroke at the caret (never a paste or a whole new value), and never inside code:
 * an inline `code span` or a ``` fence keeps its "->" as typed.
 */
import type { TextEdit } from "./format";

/** Is `index` inside an open ``` fence or an open `code span` of `text` (up to that point)? */
function insideCode(text: string, index: number): boolean {
  let fences = 0;
  let pos = 0;
  while (pos + 3 <= index) {
    const found = text.indexOf("```", pos);
    if (found === -1 || found + 3 > index) break;
    fences++;
    pos = found + 3;
  }
  if ((fences & 1) === 1) return true;
  const lineStart = index === 0 ? 0 : text.lastIndexOf("\n", index - 1) + 1;
  let ticks = 0;
  for (let i = lineStart; i < index; i++) {
    if (text.charCodeAt(i) === 96) {
      if (i + 2 < index && text.charCodeAt(i + 1) === 96 && text.charCodeAt(i + 2) === 96) {
        i += 2;
      } else {
        ticks++;
      }
    }
  }
  return (ticks & 1) === 1;
}

/**
 * The arrow edit for a keystroke, or null: `prev` is the text before the change, `next` after it, `caret` where the
 * caret is now. Fires only when exactly one ">" was typed right after a "-" (not "-->", not "<->").
 */
export function typedArrow(prev: string, next: string, caret: number): TextEdit | null {
  if (next.length !== prev.length + 1) return null;
  if (caret < 2 || next[caret - 1] !== ">" || next[caret - 2] !== "-") return null;
  // The one character typed is that ">": the rest of the text is unchanged around it.
  const prefixLen = caret - 1;
  for (let i = 0; i < prefixLen; i++) if (next.charCodeAt(i) !== prev.charCodeAt(i)) return null;
  for (let i = caret; i < next.length; i++) if (next.charCodeAt(i) !== prev.charCodeAt(i - 1)) return null;
  const before = next[caret - 3];
  if (before === "-" || before === "<") return null;
  if (insideCode(next, caret - 2)) return null;
  const value = `${next.slice(0, caret - 2)}→${next.slice(caret)}`;
  return { value, start: caret - 1, end: caret - 1 };
}
