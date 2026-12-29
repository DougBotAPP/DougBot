import { expect, test } from "bun:test";
import * as Y from "yjs";
import { array, bool, forAll, int, pick, record, tuple } from "../../ui/testing/property";
import { canvasText } from "../src/canvas";
import { normalizeRuns, parseInlineMarkdown, readBlocks, writeBlocks } from "../src/document";
import {
  clipRich,
  editParagraphTexts,
  fragmentText,
  normalizeRich,
  readRich,
  richFromText,
  richLength,
  richText,
  writeRich,
} from "../src/rich";
import { readDeck, slidesText } from "../src/slides";
import { parseTsv, toTsv } from "../src/spreadsheet/clipboard";
import { book, put, val } from "./formula-helpers";

test("412d824b0e: one-column clipboard round trips including all trailing empty rows", () => {
  forAll(tuple(array(pick(["", "a", "\t", '"', "a\r\nb", 'x"\n', "🍀"])), int(1, 25)), ([cells, trailing]) => {
    const rows = [...cells, ...Array<string>(trailing).fill("")].map((v) => [v]);
    expect(parseTsv(toTsv(rows))).toEqual(rows);
  });
});

test("875e9b65e3: MOD of a tiny same-sign dividend keeps the exact input through the formula engine", () => {
  const b = book();
  forAll(tuple(int(1, 9999), int(16, 110), pick([-1, 1])), ([n, power, sign]) => {
    put(b, "A1", sign * n);
    put(b, "B1", sign * 10 ** (power + 4));
    put(b, "C1", "=MOD(A1,B1)");
    expect(val(b, "C1")).toBe(sign * n);
  });
  b.doc.destroy();
});

const run = record({
  text: pick(["", "\n", "a\rb", "🍀", "a\r\nb", "Olá", " ", "1"]),
  bold: pick([true, undefined] as const),
  code: pick([true, undefined] as const),
  link: pick([undefined, "https://x", "mailto:a@b", "invalid"]),
});
const paragraphs = array(record({ runs: array(run, { max: 6 }) }), { min: 1, max: 5 });

test("a rich preview is the exact UTF-16 prefix even at paragraph boundaries", () => {
  forAll(paragraphs, (raw) => {
    const rich = normalizeRich(raw);
    const text = richText(rich);
    for (let i = 0; i <= text.length + 1; i++) {
      const cut = clipRich(rich, i);
      expect(richText(cut)).toBe(text.slice(0, i));
      expect(richLength(cut)).toBe(Math.min(i, text.length));
    }
  });
});

test("both Yjs schemas keep their own canonical runs through serialization", () => {
  forAll(paragraphs, (raw) => {
    const doc = new Y.Doc();
    const rich = normalizeRich(raw);
    const blocks = raw.map(({ runs }) => ({ type: "paragraph" as const, runs: normalizeRuns(runs) }));
    expect(rich.every((p) => p.runs.every((r) => !("code" in r)))).toBe(true);
    expect(normalizeRich(rich)).toEqual(rich);
    writeRich(doc.getXmlFragment("r"), raw);
    writeBlocks(doc.getXmlFragment("d"), blocks);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    expect(fragmentText(peer.getXmlFragment("r"))).toBe(richText(rich));
    expect(readRich(peer.getXmlFragment("r"))).toEqual(rich);
    expect(readBlocks(peer.getXmlFragment("d"))).toEqual(blocks);
    doc.destroy();
    peer.destroy();
  });
});

test("pasting a group inherits its predecessor or the first paragraph, and leaves original nodes intact", () => {
  forAll(tuple(int(0, 2), int(1, 32), bool), ([at, count, remove]) => {
    const doc = new Y.Doc();
    const f = doc.getXmlFragment("r");
    const old = [
      { list: "bullet" as const, level: 2, runs: [{ text: "A", bold: true as const }] },
      { align: "right" as const, runs: [{ text: "B" }] },
    ];
    writeRich(f, old);
    const nodes = f.toArray();
    const next = ["A", "B"];
    const paste = Array.from({ length: count }, (_, i) => (i % 2 ? "" : `🍀${i}`));
    next.splice(at, 0, ...paste);
    editParagraphTexts(f, next);

    const template = at === 2 ? { align: "right" as const } : { list: "bullet" as const, level: 2 };
    const added = paste.map((text) => ({ ...template, runs: text ? [{ text }] : [] }));
    expect(readRich(f)).toEqual([...old.slice(0, at), ...added, ...old.slice(at)]);
    if (remove) {
      editParagraphTexts(f, ["A", "B"]);
      expect(readRich(f)).toEqual(old);
    }
    for (const [i, node] of nodes.entries()) expect(f.get(i + (!remove && i >= at ? count : 0)) === node).toBe(true);
    doc.destroy();
  });
});

test("unclosed brackets and underscores preserve later formatting and nested link labels", () => {
  forAll(tuple(int(1, 500), pick(["[", " _a "])), ([n, opener]) => {
    const prefix = `x${opener.repeat(n)}`;
    const link = "https://example.com";
    expect(richFromText(`${prefix}[a[b]c](${link}) **end**`)).toEqual([
      { runs: [{ text: prefix }, { text: "a[b]c", link }, { text: " " }, { text: "end", bold: true }] },
    ]);
  });
});

test("underline offsets stay in the original string when case conversion expands letters", () => {
  forAll(tuple(int(1, 20), pick(["u", "U"])), ([n, tag]) => {
    const before = "İ".repeat(n);
    expect(parseInlineMarkdown(`${before}<${tag}>a</U>b`)).toEqual([
      { text: before },
      { text: "a", underline: true },
      { text: "b" },
    ]);
  });
});

test("deck search and slide indices follow first occurrence, then missing slides sorted by id", () => {
  forAll(array(pick(["c", "a", "b", "gone"])), (order) => {
    const doc = new Y.Doc();
    doc.getArray("slideOrder").push(order);
    const ids = ["b", "a", "c"];
    for (const id of ids) doc.getMap("slides").set(id, new Y.Map([["notes", id]]));
    const expected = [...new Set([...order.filter((id) => id !== "gone"), ...ids.sort()])];
    expect(slidesText(doc)).toEqual(expected.join("\n\n"));
    expect(readDeck(doc).slides.map((s) => [s.id, s.index])).toEqual(expected.map((id, i) => [id, i]));
    doc.destroy();
  });
});

test("canvas search visits frames exactly once even after concurrent moves create cycles or orphans", () => {
  forAll(array(int(0, 20), { min: 1 }), (parents) => {
    const doc = new Y.Doc();
    const ids = parents.map((_, i) => String(i));
    parents.forEach((parent, i) => {
      const id = String(i);
      doc.getMap("shapes").set(
        id,
        new Y.Map([
          ["name", id],
          ["type", "frame"],
          ["parent", String(parent)],
        ]),
      );
    });
    expect(canvasText(doc).split("\n").sort()).toEqual(ids.sort());
    doc.destroy();
  });
});
