import { expect, test } from "bun:test";
import { DOC_MARKS, writeBlocks } from "@dougbot/live/document";
import { paragraphAttrs, RICH_MARKS, RICH_MAX_LEVEL, writeRich } from "@dougbot/live/rich";
import { setupDom } from "@dougbot/ui/testing/dom";
import { DOMParser, DOMSerializer } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { ySyncPlugin } from "y-prosemirror";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { commentKey, commentMarks } from "@/components/live/document/plugins";
import { docPresence, docPresenceKey } from "@/components/live/document/presence";
import { docParagraphAttrs, docSchema } from "@/components/live/document/schema";
import { richCursors, richCursorsKey } from "@/components/live/rich/cursors";
import { paragraphDomAttrs, richSchema } from "@/components/live/rich/schema";
import { declarations } from "./built-css";

setupDom();

test("the two paragraph renderers share only alignment, indentation and list kind", () => {
  for (const align of ["left", "center", "right", "end", null]) {
    for (const level of [-2, 0, 1.5, 4, 9, "3", Number.NaN]) {
      for (const list of ["bullet", "ordered", "ol", null]) {
        const attrs = { align, level, list, n: 3, id: "a1b2c3d4e5" };
        const valid = paragraphAttrs({ align, list, level: typeof level === "number" ? level : 0 });
        const expected = {
          ...(valid.align && { style: `text-align: ${valid.align}` }),
          ...(valid.level && { "data-level": String(valid.level) }),
          ...(valid.list && { "data-list": valid.list }),
        };
        expect(docParagraphAttrs(attrs)).toEqual(expected);
        expect(paragraphDomAttrs(attrs)).toEqual({ class: "rt-p", ...expected, "data-n": "3" });
      }
    }
  }
});

test("7cec19152b 1ce8e80c9f keep the comment accent on the quoted text across marks", async () => {
  const css = await Bun.file(`${import.meta.dir}/../src/components/live/document/document.css`).text();
  const accent = Object.fromEntries(declarations(css, ".lf-doc__comment"));
  for (const property of ["background", "border-bottom"]) {
    expect(accent[property]).toContain("var(--db-verde-acento");
  }
  for (const name of DOC_MARKS) {
    const mark = docSchema.mark(name, { color: "#0063d1", href: "mailto:a@b.c" });
    const paragraph = docSchema.node("paragraph", null, [
      docSchema.text("Plano "),
      docSchema.text("de vendas", [mark]),
    ]);
    const state = EditorState.create({
      doc: docSchema.node("doc", null, paragraph),
      plugins: [commentMarks(() => {})],
    });
    const comment = { id: "c1", text: "Plano de", title: "Revisar" };
    const view = new EditorView(null, { state: state.apply(state.tr.setMeta(commentKey, [comment])) });
    try {
      const words = [...view.dom.querySelectorAll(".lf-doc__comment")].map((el) => el.textContent).join("");
      expect(words).toBe(comment.text);
    } finally {
      view.destroy();
    }
  }
});

for (const [editor, schema, names] of [
  ["document", docSchema, DOC_MARKS],
  ["box", richSchema, RICH_MARKS],
] as const) {
  test(`a060298583 ${editor} preserves every combination of marks through copy and paste`, () => {
    const parser = DOMParser.fromSchema(schema);
    const serializer = DOMSerializer.fromSchema(schema);
    expect(Object.keys(schema.marks)).toEqual([...names]);
    for (let mask = 0; mask < 2 ** names.length; mask++) {
      const marks = names
        .filter((_, i) => mask & (1 << i))
        .map((name) => schema.mark(name, { color: "#0063d1", href: "mailto:a@b.c" }));
      const paragraph = schema.node("paragraph", { align: "center" }, schema.text("Olá, mundo", marks));
      const html = document.createElement("div");
      html.append(serializer.serializeNode(paragraph));
      expect(parser.parse(html).firstChild?.eq(paragraph)).toBe(true);
    }
  });

  test(`${editor} takes list kind from the nearest list and caps its depth`, () => {
    const parser = DOMParser.fromSchema(schema);
    for (const tag of ["ol", "ul"]) {
      for (let depth = 0; depth <= RICH_MAX_LEVEL + 2; depth++) {
        const html = document.createElement("div");
        const item = `<${tag}><li style="text-align: end">Pão</li></${tag}>`;
        html.innerHTML = "<ul><li>Leite".repeat(depth) + item + "</li></ul>".repeat(depth);
        const last = parser.parse(html).lastChild;
        expect(last?.textContent).toBe("Pão");
        expect(last?.attrs).toMatchObject({
          list: tag === "ol" ? "ordered" : "bullet",
          level: Math.min(depth, RICH_MAX_LEVEL),
          align: "right",
        });
      }
    }
  });

  test(`${editor} filters pasted theme colors and unsafe stored values`, () => {
    const rule = schema.marks.color.spec.parseDOM?.find((r) => "style" in r && r.style === "color");
    if (!rule || !("style" in rule) || !rule.getAttrs) throw new Error("Missing color rule");
    for (const color of ["#fff", "#000"]) {
      expect(rule.getAttrs(color)).toEqual(editor === "document" ? { color } : false);
    }
    for (const color of ["#ffffff", "#000000", "rgba(10,20,30,0)", "url(evil)"]) {
      expect(rule.getAttrs(color)).toBe(false);
    }
    const unsafe = [schema.mark("link", { href: "javascript:alert(1)" }), schema.mark("color", { color: "url(evil)" })];
    const html = document.createElement("div");
    html.append(DOMSerializer.fromSchema(schema).serializeNode(schema.text("Texto", unsafe)));
    expect(html.textContent).toBe("Texto");
    expect(html.querySelector("[href], [style]")).toBeNull();
  });

  test(`a060298583 ${editor} sends each selection once and draws it in either direction at the remote head`, () => {
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment("text");
    const text = "Plano de vendas";
    const runs = [{ text }];
    if (editor === "box") writeRich(fragment, [{ runs }]);
    else writeBlocks(fragment, [{ type: "paragraph", runs }]);
    const awareness = new Awareness(doc);
    const look = () => ({ name: "Bea", color: "#b5179e", onColor: "#fff" });
    const options = { awareness, look, broadcast: true };
    const plugin =
      editor === "box"
        ? richCursors(options)
        : docPresence({ ...options, agentCaret: () => document.createElement("span") });
    const key = editor === "box" ? richCursorsKey : docPresenceKey;
    const view = new EditorView(document.body, {
      state: EditorState.create({ schema, plugins: [ySyncPlugin(fragment), plugin] }),
    });
    try {
      view.focus();
      const remote = awareness.clientID + 1;
      const positions = [1, 6, text.length + 1];
      for (const anchor of positions) {
        for (const head of positions) {
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head)));
          const local = awareness.getLocalState();
          awareness.states.set(remote, { ...local, user: { kind: "person", id: "bea" } });
          view.dispatch(view.state.tr.setMeta(key, true));
          expect(awareness.getLocalState()).toBe(local);
          const decorations = key.getState(view.state)?.find() ?? [];
          expect(decorations.filter((d) => d.from === d.to).map((d) => d.from)).toEqual([head]);
          const selected = decorations.filter((d) => d.from < d.to).map((d) => [d.from, d.to]);
          expect(selected).toEqual(anchor === head ? [] : [[Math.min(anchor, head), Math.max(anchor, head)]]);
        }
      }
      view.dom.blur();
      expect(awareness.getLocalState()?.cursorPm).toBeNull();
      const other = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(doc.getXmlFragment("other"), 0));
      const elsewhere = { anchor: other, head: other };
      awareness.setLocalStateField("cursorPm", elsewhere);
      view.destroy();
      expect(awareness.getLocalState()?.cursorPm).toEqual(elsewhere);
    } finally {
      if (!view.isDestroyed) view.destroy();
      doc.destroy();
    }
  });
}
