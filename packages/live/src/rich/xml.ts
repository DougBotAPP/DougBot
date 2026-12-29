import * as Y from "yjs";
import type { DocRun } from "../document/types";

type Attrs = Record<string, unknown>;

/** y-prosemirror names a mark that may overlap itself `name--<hash>`; ours never do, but read both. */
const HASHED_MARK = /^(.*)--[a-zA-Z0-9+/=]{8}$/;

const markName = (attribute: string) => HASHED_MARK.exec(attribute)?.[1] ?? attribute;

function runOf(text: string, attributes: Attrs | undefined): DocRun {
  const run: DocRun = { text };
  if (!attributes) return run;
  for (const [attribute, value] of Object.entries(attributes)) {
    if (value === null || value === undefined) continue;
    const key = markName(attribute);
    if (key === "color") {
      const color = (value as { color?: unknown }).color;
      if (typeof color === "string") run.color = color;
    } else if (key === "link") {
      const href = (value as { href?: unknown }).href;
      if (typeof href === "string") run.link = href;
    } else if (key === "bold" || key === "italic" || key === "underline" || key === "strike" || key === "code") {
      run[key] = true;
    }
  }
  return run;
}

export function textRuns(text: Y.XmlText): DocRun[] {
  const runs: DocRun[] = [];
  for (const op of text.toDelta() as { insert?: unknown; attributes?: Attrs }[]) {
    if (typeof op.insert === "string" && op.insert) runs.push(runOf(op.insert, op.attributes));
  }
  return runs;
}

/** An element's inline content as runs: texts, line breaks, and the words of anything else inside. */
export function inlineRuns(node: Y.XmlElement | Y.XmlFragment): DocRun[] {
  const runs: DocRun[] = [];
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) runs.push(...textRuns(child));
    else if (child instanceof Y.XmlElement) {
      if (child.nodeName === "hard_break") runs.push({ text: "\n" });
      else runs.push(...inlineRuns(child));
    }
  }
  return runs;
}

/** XmlText's own toString serializes tags. Use Y.Text's public plain-text reader to skip mark decoding. */
export function plainOf(node: Y.XmlElement | Y.XmlText): string {
  if (node instanceof Y.XmlText) return Y.Text.prototype.toString.call(node);
  let text = "";
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) text += plainOf(child);
    else if (child instanceof Y.XmlElement) text += child.nodeName === "hard_break" ? "\n" : plainOf(child);
  }
  return text;
}

function markAttributes(run: DocRun): Attrs {
  const attributes: Attrs = {};
  if (run.bold) attributes.bold = {};
  if (run.italic) attributes.italic = {};
  if (run.underline) attributes.underline = {};
  if (run.strike) attributes.strike = {};
  if (run.code) attributes.code = {};
  if (run.color) attributes.color = { color: run.color };
  if (run.link) attributes.link = { href: run.link };
  return attributes;
}

/** Inline content: texts and line breaks, as y-prosemirror lays them out. */
export function inlineNodes(runs: readonly DocRun[]): (Y.XmlText | Y.XmlElement)[] {
  const nodes: (Y.XmlText | Y.XmlElement)[] = [];
  let pending: { insert: string; attributes: Attrs }[] = [];
  const flush = () => {
    if (!pending.length) return;
    const text = new Y.XmlText();
    text.applyDelta(pending);
    nodes.push(text);
    pending = [];
  };
  for (const run of runs) {
    run.text.split("\n").forEach((part, i) => {
      if (i > 0) {
        flush();
        nodes.push(new Y.XmlElement("hard_break"));
      }
      if (part) pending.push({ insert: part, attributes: markAttributes(run) });
    });
  }
  flush();
  return nodes;
}

export function inTransaction(fragment: Y.XmlFragment, origin: unknown, fn: () => void): void {
  const doc = fragment.doc;
  if (doc) doc.transact(fn, origin);
  else fn();
}
