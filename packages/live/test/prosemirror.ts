import * as Y from "yjs";
import type { DocRun } from "../src/document/types";

export type PMJson = {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PMJson[];
  text?: string;
  marks?: unknown[];
};

function marksJson(run: DocRun): { type: string; attrs?: Record<string, unknown> }[] {
  const marks: { type: string; attrs?: Record<string, unknown> }[] = [];
  if (run.bold) marks.push({ type: "bold" });
  if (run.italic) marks.push({ type: "italic" });
  if (run.underline) marks.push({ type: "underline" });
  if (run.strike) marks.push({ type: "strike" });
  if (run.code) marks.push({ type: "code" });
  if (run.color) marks.push({ type: "color", attrs: { color: run.color } });
  if (run.link) marks.push({ type: "link", attrs: { href: run.link } });
  return marks;
}

export const inlineJson = (runs: readonly DocRun[]): PMJson[] =>
  runs.flatMap((run) =>
    run.text
      .split("\n")
      .flatMap((part, i): PMJson[] => [
        ...(i > 0 ? [{ type: "hard_break" }] : []),
        ...(part ? [{ type: "text", text: part, marks: marksJson(run) }] : []),
      ]),
  );

/** A fragment's structure, exactly: names, attributes, and each text's inserts with their attributes. */
export function dump(node: Y.XmlFragment | Y.XmlElement | Y.XmlText): unknown {
  if (node instanceof Y.XmlText) return { delta: node.toDelta() };
  const children = node.toArray().map((child) => dump(child as Y.XmlElement | Y.XmlText));
  return node instanceof Y.XmlElement ? { name: node.nodeName, attrs: node.getAttributes(), children } : children;
}

export function fragments(): { ours: Y.XmlFragment; theirs: Y.XmlFragment } {
  const doc = new Y.Doc();
  return { ours: doc.getXmlFragment("ours"), theirs: doc.getXmlFragment("theirs") };
}

/** Preserve the original document corpora across both encodings and Markdown. */
export function corpusRandom(seed: number) {
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
  return { rand, pick };
}
