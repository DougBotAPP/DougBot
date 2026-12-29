import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type DocBlock,
  deleteBlocks,
  documentBody,
  documentSource,
  insertBlocks,
  readDocument,
  replaceBlocks,
  rewriteDocument,
  setDocumentSource,
  writeDocument,
} from "@dougbot/live/document";
import * as Y from "yjs";
import { IncrementalDocReader } from "../../src/features/live-files/document/reader";
import {
  applyDiff,
  editableElement,
  formatRange,
  plainOf,
  textDiff,
} from "../../src/features/live-files/document/text";

/**
 * Mobile document incremental reader & directory handle lookup (ADR 0200):
 * - `IncrementalDocReader` stays 100% equal to `readDocument(doc)` across inline edits, nested quote/table edits,
 *   block insertions/deletions/replacements, remote Yjs merges, and metadata updates while preserving exact object
 *   identity (`===`) on untouched blocks so `memo(BlockView)` skips them.
 * - `Directory.agentByHandle` provides O(1) handle lookup (including previous handles) for `MessageRow` and `EventLine`.
 */

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("IncrementalDocReader parity and referential identity", () => {
  test("an inline edit on a 500-block document preserves identity on 499/500 blocks", () => {
    const doc = new Y.Doc();
    const initial: DocBlock[] = Array.from({ length: 500 }, (_, i) =>
      i % 20 === 0
        ? { type: "heading", id: `b${String(i).padStart(5, "0")}`, level: 2, runs: [{ text: `Section ${i}` }] }
        : {
            type: "paragraph",
            id: `b${String(i).padStart(5, "0")}`,
            ...(i % 5 === 0 ? { list: "ordered" as const } : {}),
            runs: [{ text: `Paragraph ${i} ` }, { text: "bold", bold: true }],
          },
    );
    writeDocument(doc, initial, null);
    setDocumentSource(doc, { name: "Spec.docx" }, null);

    const reader = new IncrementalDocReader(doc);
    reader.attach();
    const snap0 = reader.read(0);
    expect(snap0.blocks).toEqual(readDocument(doc));
    expect(snap0.source).toEqual({ name: "Spec.docx" });

    // No change -> returns exact same snapshot object.
    expect(reader.read(0)).toBe(snap0);

    // Edit a single character inside block 250.
    const el250 = editableElement(documentBody(doc).get(250) as Y.XmlElement) as Y.XmlElement;
    const beforeText = plainOf(el250);
    const diff = textDiff(beforeText, `${beforeText}!`);
    if (!diff) throw new Error("expected diff");
    doc.transact(() => applyDiff(el250, diff, {}));

    const snap1 = reader.read(1);
    expect(snap1.blocks).toEqual(readDocument(doc));
    expect(snap1.source).toBe(snap0.source);

    let unchangedRefs = 0;
    for (let i = 0; i < 500; i++) {
      if (i === 250) expect(snap1.blocks[i]).not.toBe(snap0.blocks[i]);
      else if (snap1.blocks[i] === snap0.blocks[i]) unchangedRefs++;
    }
    expect(unchangedRefs).toBe(499);
    reader.detach();
  });

  test("stays 100% equal to readDocument across 150 randomized inline, structural, nested, and remote edits", () => {
    const rand = mulberry32(777);
    const doc = new Y.Doc();
    writeDocument(
      doc,
      [
        { type: "heading", id: "h0001", level: 1, runs: [{ text: "Title" }] },
        { type: "paragraph", id: "p0001", list: "ordered", runs: [{ text: "First item" }] },
        { type: "paragraph", id: "p0002", list: "ordered", runs: [{ text: "Second item" }] },
        { type: "blockquote", id: "q0001", blocks: [{ type: "paragraph", runs: [{ text: "Quoted words" }] }] },
        { type: "code_block", id: "c0001", language: "ts", text: "const x = 1;" },
        { type: "horizontal_rule", id: "r0001" },
        { type: "image", id: "i0001", asset: "asset1234567890", alt: "Diagram" },
        {
          type: "table",
          id: "t0001",
          header: true,
          rows: [
            [
              { blocks: [{ type: "paragraph", runs: [{ text: "Col A" }] }] },
              { blocks: [{ type: "paragraph", runs: [{ text: "Col B" }] }] },
            ],
            [
              { blocks: [{ type: "paragraph", runs: [{ text: "Val 1" }] }] },
              { blocks: [{ type: "paragraph", runs: [{ text: "Val 2" }] }] },
            ],
          ],
        },
      ],
      null,
    );

    const reader = new IncrementalDocReader(doc);
    // Detached read before attach must still match.
    expect(reader.read(0).blocks).toEqual(readDocument(doc));

    reader.attach();
    let prev = reader.read(1);
    expect(prev.blocks).toEqual(readDocument(doc));

    const body = documentBody(doc);
    for (let step = 2; step <= 151; step++) {
      const r = rand();
      const blocks = readDocument(doc);
      if (r < 0.4) {
        // Inline text edit in a random editable block (paragraph, heading, quote, code).
        const idx = Math.floor(rand() * body.length);
        const node = body.get(idx);
        const el = node instanceof Y.XmlElement ? editableElement(node) : null;
        if (el) {
          const text = plainOf(el);
          const at = Math.floor(rand() * (text.length + 1));
          const next =
            rand() < 0.7
              ? `${text.slice(0, at)}z${text.slice(at)}`
              : text.slice(0, Math.max(0, at - 1)) + text.slice(at);
          const diff = textDiff(text, next);
          if (diff) doc.transact(() => applyDiff(el, diff, {}));
        }
      } else if (r < 0.52) {
        // Format bold/italic range inside an editable paragraph.
        const idx = Math.floor(rand() * body.length);
        const node = body.get(idx);
        const el = node instanceof Y.XmlElement && node.nodeName === "paragraph" ? editableElement(node) : null;
        if (el) {
          const len = plainOf(el).length;
          if (len > 1) {
            const a = Math.floor(rand() * (len - 1));
            const b = a + 1 + Math.floor(rand() * (len - a - 1));
            doc.transact(() => formatRange(el, a, b, { bold: rand() < 0.5 ? {} : null }));
          }
        }
      } else if (r < 0.62) {
        // Edit text deep inside a table cell (nested 4 levels under `body`).
        for (let i = 0; i < body.length; i++) {
          const node = body.get(i);
          if (node instanceof Y.XmlElement && node.nodeName === "table") {
            const row = node.get(0);
            const cell = row instanceof Y.XmlElement ? row.get(0) : null;
            const para = cell instanceof Y.XmlElement ? cell.get(0) : null;
            const text = para instanceof Y.XmlElement ? para.get(0) : null;
            if (text instanceof Y.XmlText) {
              doc.transact(() => text.insert(text.length, "!"));
            }
            break;
          }
        }
      } else if (r < 0.74 && blocks.length < 30) {
        // Insert a new block.
        const anchor = blocks[Math.floor(rand() * blocks.length)]?.id;
        insertBlocks(
          doc,
          [{ type: "paragraph", runs: [{ text: `Inserted ${step}` }] }],
          anchor ? { after: anchor } : {},
          null,
        );
      } else if (r < 0.82 && blocks.length > 4) {
        // Delete a non-table block.
        const victims = blocks.filter((b) => b.id && b.type !== "table");
        const victim = victims[Math.floor(rand() * victims.length)];
        if (victim?.id) deleteBlocks(doc, victim.id, undefined, null);
      } else if (r < 0.89) {
        // Replace a block (either in-place same type or changing type).
        const candidates = blocks.filter((b) => b.id && (b.type === "paragraph" || b.type === "heading"));
        const target = candidates[Math.floor(rand() * candidates.length)];
        if (target?.id) {
          const next: DocBlock =
            rand() < 0.5
              ? { type: "heading", level: 2, runs: [{ text: `Replaced ${step}` }] }
              : { type: "paragraph", list: "bullet", runs: [{ text: `Bullet ${step}` }] };
          replaceBlocks(doc, target.id, undefined, [next], null);
        }
      } else if (r < 0.94) {
        // Remote update merged from a second Y.Doc (simulates peer editing concurrently).
        const peer = new Y.Doc();
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
        insertBlocks(peer, [{ type: "paragraph", runs: [{ text: `Peer ${step}` }] }], {}, null);
        const update = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc));
        peer.destroy();
        Y.applyUpdate(doc, update);
      } else if (r < 0.97) {
        // Meta change only: all blocks must keep exact reference identity!
        setDocumentSource(doc, { name: `Import-${step}.docx` }, null);
        const snap = reader.read(step);
        expect(snap.blocks).toBe(prev.blocks);
        expect(snap.source).toEqual(documentSource(doc));
        prev = snap;
        continue;
      } else {
        // Full rewriteDocument (changes only diffed blocks).
        const nextBlocks = [
          ...blocks.slice(0, 6),
          { type: "paragraph" as const, runs: [{ text: `Rewritten ${step}` }] },
        ];
        rewriteDocument(doc, nextBlocks, null);
      }

      const snap = reader.read(step);
      expect(snap.blocks, `step ${step} blocks parity`).toEqual(readDocument(doc));
      expect(snap.source, `step ${step} source parity`).toEqual(documentSource(doc));
      prev = snap;
    }

    // Image losing and regaining its asset (flips readable nullness).
    const imgIdx = body.toArray().findIndex((n) => n instanceof Y.XmlElement && n.nodeName === "image");
    if (imgIdx >= 0) {
      const img = body.get(imgIdx) as Y.XmlElement;
      doc.transact(() => img.removeAttribute("asset"));
      expect(reader.read(200).blocks).toEqual(readDocument(doc));
      doc.transact(() => img.setAttribute("asset", "asset9999999999"));
      expect(reader.read(201).blocks).toEqual(readDocument(doc));
    }

    reader.detach();
  });
});

describe("Directory.agentByHandle O(1) lookup for mobile chat rows", () => {
  test("MessageRow and EventLine read dir.agentByHandle instead of scanning agentById per row", () => {
    const messageRow = readFileSync(join(import.meta.dir, "../../src/features/chat/MessageRow.tsx"), "utf8");
    const eventLine = readFileSync(join(import.meta.dir, "../../src/features/chat/EventLine.tsx"), "utf8");
    expect(messageRow).toContain("dir.agentByHandle.get(handle)?.id");
    expect(messageRow).not.toContain("agentsByAnyHandle");
    expect(eventLine).toContain("dir.agentByHandle.get(handle.toLowerCase())?.name");
    expect(eventLine).not.toContain("agentsByAnyHandle");
  });
});
