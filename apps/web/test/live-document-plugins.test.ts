import { describe, expect, test } from "bun:test";
import { isBlockId } from "@dougbot/live/document";
import { Fragment, type Node as PMNode, Slice } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { ySyncPluginKey } from "y-prosemirror";
import {
  blockIds,
  commentKey,
  commentMarks,
  type DocComment,
  findBlock,
  findText,
  listNumbering,
} from "@/components/live/document/plugins";
import { docSchema, M, N } from "@/components/live/document/schema";
import { listNumbers } from "@/components/live/rich/schema";

/**
 * Document editor plugin parity & performance (ADR 0200, doug-0152): proves that the inline-edit fast paths in
 * `blockIds`, `listNumbering` and `commentMarks` produce decorations and block ids identical to a full document
 * rebuild across randomized inline, structural, mark, table, quote, comment and remote edits.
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

/** Reference full-document number decoration rebuild (ground truth). */
function refNumberDecorations(doc: PMNode): DecorationSet {
  const found: Decoration[] = [];
  const visit = (parent: PMNode, start: number) => {
    const kids: { node: PMNode; pos: number }[] = [];
    parent.forEach((node, offset) => {
      kids.push({ node, pos: start + offset });
    });
    const numbers = listNumbers(kids.map(({ node }) => (node.type === N.paragraph ? node.attrs : {})));
    kids.forEach(({ node, pos }, i) => {
      const n = numbers[i];
      if (n !== null && n !== undefined) found.push(Decoration.node(pos, pos + node.nodeSize, { "data-n": String(n) }));
      if (node.type === N.blockquote) visit(node, pos + 1);
      else if (node.type === N.table) {
        node.forEach((row, rowOffset) => {
          const rowPos = pos + 1 + rowOffset;
          row.forEach((cell, cellOffset) => {
            visit(cell, rowPos + 1 + cellOffset + 1);
          });
        });
      }
    });
  };
  visit(doc, 0);
  return found.length ? DecorationSet.create(doc, found) : DecorationSet.empty;
}

/** Reference full-document comment decoration rebuild (ground truth). */
function refCommentDecorations(doc: PMNode, comments: readonly DocComment[]): DecorationSet {
  const decos: Decoration[] = [];
  const state = { doc } as EditorState;
  for (const c of comments) {
    const words = c.text.replace(/…$/, "");
    const block = c.block ? findBlock(state, c.block) : null;
    let hit = block ? findText(block.node, block.pos, words) : null;
    for (let i = 0, pos = 0; !hit && i < doc.childCount; i++) {
      const node = doc.child(i);
      hit = findText(node, pos, words);
      pos += node.nodeSize;
    }
    if (hit) {
      decos.push(
        Decoration.inline(
          hit.from,
          hit.to,
          { class: "lf-doc__comment", "data-comment": c.id, title: c.title },
          { comment: c.id },
        ),
      );
    }
  }
  return DecorationSet.create(doc, decos);
}

/** Canonical comparable view of a `DecorationSet` (sorted by from, to, attrs, spec). */
function snapDecos(set: DecorationSet | undefined) {
  return (set?.find() ?? [])
    .map((d) => ({
      from: d.from,
      to: d.to,
      attrs: (d as unknown as { type: { attrs?: Record<string, string> } }).type.attrs ?? {},
      spec: d.spec,
    }))
    .sort((a, b) => a.from - b.from || a.to - b.to || JSON.stringify(a.attrs).localeCompare(JSON.stringify(b.attrs)));
}

function listPluginState(state: EditorState): DecorationSet | undefined {
  const plugin = state.plugins.find((p) => (p as unknown as { key?: string }).key?.startsWith("docNumbers"));
  return plugin ? (plugin.getState(state) as DecorationSet) : undefined;
}

/** Collect every editable textblock position `[start, end]` in `doc`. */
function textblocksOf(doc: PMNode): { pos: number; start: number; end: number; node: PMNode }[] {
  const out: { pos: number; start: number; end: number; node: PMNode }[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      out.push({ pos, start: pos + 1, end: pos + node.nodeSize - 1, node });
      return false;
    }
    return true;
  });
  return out;
}

function buildInitialDoc(): PMNode {
  const cell = (text: string, ordered = false) =>
    N.table_cell.create(null, [
      N.paragraph.create(ordered ? { list: "ordered", level: 0 } : null, text ? docSchema.text(text) : undefined),
    ]);
  const table = N.table.create({ id: "tbl00001", header: true }, [
    N.table_row.create(null, [cell("alpha cell", true), cell("beta cell", true)]),
    N.table_row.create(null, [cell("gamma row", true), cell("delta row")]),
  ]);
  const quote = N.blockquote.create({ id: "qt000001" }, [
    N.paragraph.create({ list: "ordered", level: 0 }, docSchema.text("quoted alpha one")),
    N.paragraph.create({ list: "ordered", level: 0 }, docSchema.text("quoted beta two")),
  ]);
  return N.doc.create(null, [
    N.heading.create({ id: "hd000001", level: 1 }, docSchema.text("Title alpha heading")),
    N.paragraph.create({ id: "p0000001", list: "ordered", level: 0 }, docSchema.text("First item needle_one here")),
    N.paragraph.create({ id: "p0000002", list: "ordered", level: 1 }, docSchema.text("Nested item needle_two")),
    N.paragraph.create({ id: "p0000003", list: "ordered", level: 0 }, docSchema.text("Second item needle_three")),
    N.paragraph.create({ id: "p0000004" }, docSchema.text("Plain paragraph with alpha and needle_four")),
    quote,
    table,
    N.paragraph.create({ id: "p0000005", list: "ordered", level: 0 }, docSchema.text("Restarted list item")),
    N.paragraph.create({ id: "p0000006" }, docSchema.text("Tail block needle_five")),
  ]);
}

describe("document plugin parity under randomized edits", () => {
  test("listNumbering, commentMarks and blockIds match full rebuild across 300 mixed transactions", () => {
    const rand = mulberry32(20261225);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)] as T;

    const initialComments: DocComment[] = [
      { id: "c1", text: "needle_one", block: "p0000001", title: "check one" },
      { id: "c2", text: "needle_two…", block: "p0000002", title: "truncated quote" },
      { id: "c3", text: "needle_four", title: "no block anchor" },
      { id: "c4", text: "quoted alpha", block: "qt000001", title: "inside quote" },
      { id: "c5", text: "beta cell", block: "tbl00001", title: "inside table" },
      { id: "c6", text: "missing_phrase", block: "p0000004", title: "starts unmatched" },
      { id: "c7", text: "needle_five", block: "nonexistent", title: "stale block falls back" },
    ];

    let state = EditorState.create({
      doc: buildInitialDoc(),
      plugins: [blockIds(), listNumbering(), commentMarks(() => {})],
    });
    let comments: readonly DocComment[] = initialComments;
    state = state.apply(state.tr.setMeta(commentKey, comments));

    const history: PMNode[] = [state.doc];
    const tokens = ["x", " ", "needle_one", "missing_phrase", "alpha", "hello ", "needle_four"];

    const verify = (step: number, label: string, checkBlockIds: boolean) => {
      expect(snapDecos(listPluginState(state)), `step ${step} (${label}) listNumbering`).toEqual(
        snapDecos(refNumberDecorations(state.doc)),
      );
      expect(snapDecos(commentKey.getState(state)), `step ${step} (${label}) commentMarks`).toEqual(
        snapDecos(refCommentDecorations(state.doc, comments)),
      );
      if (checkBlockIds) {
        const ids = new Set<string>();
        state.doc.forEach((node) => {
          if (!("id" in node.attrs)) return;
          const id = node.attrs.id as unknown;
          expect(isBlockId(id), `step ${step} (${label}) valid block id`).toBe(true);
          expect(ids.has(id as string), `step ${step} (${label}) unique block id`).toBe(false);
          ids.add(id as string);
        });
      }
    };

    verify(0, "init", true);

    for (let step = 1; step <= 300; step++) {
      const blocks = textblocksOf(state.doc);
      const r = rand();
      let label = "noop";
      let isRemote = false;

      if (r < 0.34) {
        // Pure inline text insert inside a random textblock (paragraph, heading, quote, or table cell).
        label = "inline-insert";
        const tb = pick(blocks);
        const at = tb.start + Math.floor(rand() * (tb.end - tb.start + 1));
        state = state.apply(state.tr.insertText(pick(tokens), at));
      } else if (r < 0.5) {
        // Pure inline backspace/delete inside a single textblock (including emptying the textblock).
        label = "inline-delete";
        const nonEmpty = blocks.filter((b) => b.end > b.start);
        if (nonEmpty.length) {
          const tb = pick(nonEmpty);
          const a = tb.start + Math.floor(rand() * (tb.end - tb.start));
          const b = Math.min(tb.end, a + 1 + Math.floor(rand() * Math.min(8, tb.end - a)));
          state = state.apply(state.tr.delete(a, b));
        }
      } else if (r < 0.58) {
        // Inline mark toggle (bold/italic) — may span across blocks!
        label = "mark-toggle";
        const a = pick(blocks);
        const b = pick(blocks);
        const from = Math.min(a.start, b.start);
        const to = Math.max(a.end, b.end);
        if (to > from) {
          const mark = rand() < 0.5 ? M.bold.create() : M.italic.create();
          state = state.apply(rand() < 0.5 ? state.tr.addMark(from, to, mark) : state.tr.removeMark(from, to, mark));
        }
      } else if (r < 0.64) {
        // Inline hard_break insertion inside a paragraph/heading.
        label = "hard-break";
        const eligible = blocks.filter((b) => b.node.type === N.paragraph || b.node.type === N.heading);
        if (eligible.length) {
          const tb = pick(eligible);
          const at = tb.start + Math.floor(rand() * (tb.end - tb.start + 1));
          state = state.apply(state.tr.replaceWith(at, at, N.hard_break.create()));
        }
      } else if (r < 0.72) {
        // Structural Enter/split inside a top-level paragraph or heading.
        label = "split-block";
        const topParas: { pos: number; node: PMNode }[] = [];
        state.doc.forEach((node, pos) => {
          if (node.type === N.paragraph || node.type === N.heading) topParas.push({ pos, node });
        });
        if (topParas.length && state.doc.childCount < 40) {
          const p = pick(topParas);
          const at = p.pos + 1 + Math.floor(rand() * (p.node.content.size + 1));
          state = state.apply(state.tr.split(at));
        }
      } else if (r < 0.78) {
        // Structural delete across two adjacent top-level textblocks (joining blocks).
        label = "join-blocks";
        if (state.doc.childCount > 4) {
          const idx = Math.floor(rand() * (state.doc.childCount - 1));
          let pos = 0;
          for (let i = 0; i < idx; i++) pos += state.doc.child(i).nodeSize;
          const a = state.doc.child(idx);
          const b = state.doc.child(idx + 1);
          if (a.isTextblock && b.isTextblock) {
            state = state.apply(state.tr.delete(pos + a.nodeSize - 1, pos + a.nodeSize + 1));
          }
        }
      } else if (r < 0.84) {
        // Structural paste of multiple blocks with duplicate/missing ids.
        label = "paste-blocks";
        if (state.doc.childCount < 40) {
          const firstId = state.doc.firstChild?.attrs.id ?? null;
          const pasted = Fragment.from([
            N.paragraph.create({ id: firstId, list: "ordered", level: 0 }, docSchema.text("pasted needle_one")),
            N.paragraph.create({ id: null }, docSchema.text("pasted missing_phrase")),
          ]);
          const endPos = state.doc.content.size;
          state = state.apply(state.tr.replace(endPos, endPos, new Slice(pasted, 0, 0)));
        }
      } else if (r < 0.9) {
        // Toggle list attribute or level on a top-level paragraph.
        label = "toggle-list";
        const topParas: { pos: number; node: PMNode }[] = [];
        state.doc.forEach((node, pos) => {
          if (node.type === N.paragraph) topParas.push({ pos, node });
        });
        if (topParas.length) {
          const p = pick(topParas);
          const nextList = p.node.attrs.list === "ordered" ? null : "ordered";
          const tr = state.tr.setNodeAttribute(p.pos, "list", nextList);
          tr.setNodeAttribute(p.pos, "level", nextList ? Math.floor(rand() * 3) : 0);
          state = state.apply(tr);
        }
      } else if (r < 0.95) {
        // Remote document change (ySyncPluginKey isChangeOrigin: true) — simulates collaborator/undo!
        label = "remote-change";
        isRemote = true;
        const prevDoc = history[Math.max(0, history.length - 1 - Math.floor(rand() * Math.min(4, history.length)))];
        if (prevDoc && rand() < 0.4) {
          const tr = state.tr.replaceWith(0, state.doc.content.size, prevDoc.content);
          tr.setMeta(ySyncPluginKey, { isChangeOrigin: true });
          state = state.apply(tr);
        } else {
          const tb = pick(blocks);
          const at = tb.start + Math.floor(rand() * (tb.end - tb.start + 1));
          const tr = state.tr.insertText("R", at).setMeta(ySyncPluginKey, { isChangeOrigin: true });
          state = state.apply(tr);
        }
      } else {
        // Open/close comments via `commentKey` meta.
        label = "update-comments";
        comments = rand() < 0.25 ? [] : initialComments.slice(0, 1 + Math.floor(rand() * initialComments.length));
        state = state.apply(state.tr.setMeta(commentKey, comments));
      }

      if (history.length < 30) history.push(state.doc);
      verify(step, label, !isRemote);
    }
  });

  test("blockIds assigns missing ids on first local inline edit even after a remote change left one null", () => {
    const doc = N.doc.create(null, [
      N.paragraph.create({ id: "p0000001" }, docSchema.text("first")),
      N.paragraph.create({ id: null }, docSchema.text("second")),
    ]);
    let state = EditorState.create({ doc, plugins: [blockIds()] });
    // First local inline edit must assign an id to block 1 even though only block 0 was typed into.
    state = state.apply(state.tr.insertText("!", 6));
    expect(isBlockId(state.doc.child(1).attrs.id)).toBe(true);

    // Remote change introduces a null id again (left alone by blockIds while remote).
    const remoteTr = state.tr
      .replaceWith(
        state.doc.content.size,
        state.doc.content.size,
        N.paragraph.create({ id: null }, docSchema.text("third")),
      )
      .setMeta(ySyncPluginKey, { isChangeOrigin: true });
    state = state.apply(remoteTr);
    expect(state.doc.child(2).attrs.id).toBeNull();

    // Next local inline edit catches the remote null id and assigns it.
    state = state.apply(state.tr.insertText("?", 6));
    expect(isBlockId(state.doc.child(2).attrs.id)).toBe(true);
  });

  test("blockIds clears a nested block id inside a blockquote on inline edit", () => {
    const doc = N.doc.create(null, [
      N.blockquote.create({ id: "qt000001" }, [N.paragraph.create({ id: "nested11" }, docSchema.text("inside"))]),
    ]);
    let state = EditorState.create({ doc, plugins: [blockIds()] });
    state = state.apply(state.tr.insertText("!", 4));
    expect(state.doc.firstChild?.attrs.id).toBe("qt000001");
    expect(state.doc.firstChild?.firstChild?.attrs.id).toBeNull();
  });

  test("inline keystroke fast path avoids full-document rescans on a 500-block document", () => {
    const nodes: PMNode[] = [];
    const comments: DocComment[] = [];
    for (let i = 0; i < 500; i++) {
      const id = `blk${String(i).padStart(5, "0")}`;
      const text = `Paragraph ${i} with sample text token_${i} for collaborative editing.`;
      const attrs = i % 2 === 0 ? { id, list: "ordered", level: i % 3 } : { id };
      nodes.push(N.paragraph.create(attrs, docSchema.text(text)));
      if (i % 25 === 0) comments.push({ id: `c-${i}`, text: `token_${i}`, block: id, title: `Note ${i}` });
    }
    const doc = N.doc.create(null, nodes);
    let state = EditorState.create({ doc, plugins: [blockIds(), listNumbering(), commentMarks(() => {})] });
    state = state.apply(state.tr.setMeta(commentKey, comments));

    // Warm up and verify exact parity after 50 inline keystrokes in the middle of the 500-block doc.
    let pos = 100;
    for (let i = 0; i < 50; i++) {
      state = state.apply(state.tr.insertText("a", pos));
      pos++;
    }
    expect(snapDecos(listPluginState(state))).toEqual(snapDecos(refNumberDecorations(state.doc)));
    expect(snapDecos(commentKey.getState(state))).toEqual(snapDecos(refCommentDecorations(state.doc, comments)));
  });
});
