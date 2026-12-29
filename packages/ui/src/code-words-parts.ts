const CODE_OR_BOLD = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;

function parseMarks(text: string, out: { text: string; mark?: "code" | "bold" }[]) {
  if (!text) return;
  if (!text.includes("`") && !text.includes("*")) {
    out.push({ text });
    return;
  }
  CODE_OR_BOLD.lastIndex = 0;
  let last = 0;
  let m = CODE_OR_BOLD.exec(text);
  while (m !== null) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    const part = m[0];
    if (part.charCodeAt(0) === 96) out.push({ text: part.slice(1, -1), mark: "code" });
    else out.push({ text: part.slice(2, -2), mark: "bold" });
    last = m.index + part.length;
    m = CODE_OR_BOLD.exec(text);
  }
  if (last < text.length) out.push({ text: text.slice(last) });
}

/**
 * A short line's `code` and **bold** spans in order, the rest as typed (a task's title, an option's label): only the
 * marks such a line carries, never a link or a mention that would take the press of what it sits in. Each of `plain`
 * (a name someone typed, put in the line) stays as typed: its backticks and asterisks neither mark it nor pair with the
 * line's own.
 */
export function codeAndBoldParts(
  text: string,
  plain: readonly (string | null | undefined)[] = [],
): { text: string; mark?: "code" | "bold" }[] {
  const out: { text: string; mark?: "code" | "bold" }[] = [];
  if (!text) return out;
  const names: string[] = [];
  const nextAt: number[] = [];
  for (let i = 0; i < plain.length; i++) {
    const n = plain[i];
    if (!n) continue;
    const at = text.indexOf(n);
    if (at >= 0) {
      names.push(n);
      nextAt.push(at);
    }
  }
  if (names.length === 0) {
    parseMarks(text, out);
    return out;
  }
  let pos = 0;
  let active = names.length;
  while (active > 0) {
    let bestIdx = -1;
    let bestAt = Number.POSITIVE_INFINITY;
    let bestLen = 0;
    for (let i = 0; i < names.length; i++) {
      let at = nextAt[i] as number;
      if (at < 0) continue;
      if (at < pos) {
        at = text.indexOf(names[i] as string, pos);
        nextAt[i] = at;
        if (at < 0) {
          active--;
          continue;
        }
      }
      const len = (names[i] as string).length;
      if (at < bestAt || (at === bestAt && len > bestLen)) {
        bestAt = at;
        bestLen = len;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    if (bestAt > pos) parseMarks(text.slice(pos, bestAt), out);
    out.push({ text: names[bestIdx] as string });
    pos = bestAt + bestLen;
  }
  if (pos < text.length) parseMarks(text.slice(pos), out);
  return out;
}
