import type { DocRun } from "../document/types";

type Marks = Omit<DocRun, "text">;

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const SAFE_HREF = /^(?:https?:\/\/|mailto:)[^\s<>"'`]+$/i;

/** A color a run may carry: "#rgb" or "#rrggbb". */
export function isRichColor(value: unknown): value is string {
  return typeof value === "string" && HEX.test(value);
}

/** A link a run may carry: https, http or mailto, nothing that runs or embeds. */
export function isRichHref(value: unknown): value is string {
  return typeof value === "string" && value.length <= 2048 && SAFE_HREF.test(value);
}

export function marksOf(run: Partial<DocRun>, document: boolean): Marks {
  const marks: Marks = {};
  if (run.bold === true) marks.bold = true;
  if (run.italic === true) marks.italic = true;
  if (run.underline === true) marks.underline = true;
  if (run.strike === true) marks.strike = true;
  if (document && run.code === true) marks.code = true;
  if (isRichColor(run.color)) marks.color = run.color;
  if (isRichHref(run.link)) marks.link = run.link;
  return marks;
}

function sameMarks(a: Marks, b: Marks): boolean {
  return (
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strike === b.strike &&
    a.code === b.code &&
    a.color === b.color &&
    a.link === b.link
  );
}

/**
 * Runs in canonical form: marks checked, empty runs dropped, line breaks never marked (a marked run is split around
 * them: ProseMirror's hard breaks carry no marks in the stored text) and neighbors with the same marks merged.
 */
export function canonicalRuns(runs: unknown, document: boolean): DocRun[] {
  const out: DocRun[] = [];
  const push = (text: string, marks: Marks) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && sameMarks(last, marks)) last.text += text;
    else out.push({ text, ...marks });
  };
  for (const run of Array.isArray(runs) ? (runs as Partial<DocRun>[]) : []) {
    if (!run || typeof run.text !== "string") continue;
    const marks = marksOf(run, document);
    const text = run.text.replace(/\r\n?/g, "\n");
    if (!text.includes("\n") || Object.keys(marks).length === 0) {
      push(text, marks);
      continue;
    }
    text.split("\n").forEach((part, i) => {
      if (i > 0) push("\n", {});
      push(part, marks);
    });
  }
  return out;
}

export function clipRuns(runs: readonly DocRun[], left: number): DocRun[] {
  const out: DocRun[] = [];
  for (const run of runs) {
    if (left <= 0) break;
    const text = run.text.slice(0, left);
    left -= text.length;
    out.push({ ...run, text });
  }
  return out;
}
