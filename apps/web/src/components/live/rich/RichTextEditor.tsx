import { LOCAL } from "@dougbot/live";
import { cx } from "@dougbot/ui";
import type { Node as PMNode } from "prosemirror-model";
import { EditorState, Plugin, PluginKey, Selection, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { redoCommand, undoCommand, ySyncPlugin, ySyncPluginKey, yUndoPlugin } from "y-prosemirror";
import { NO_FORMAT, type RichFormat, richFormat, richInputRules, richKeymap, sameFormat } from "./commands";
import { richCursors } from "./cursors";
import type { RichTextProps } from "./RichText";
import { richViews } from "./rich-views";
import { listNumbers, richSchema } from "./schema";
import { redoWith, richUndo, undoWith } from "./undo";

const placeholderKey = /* @__PURE__ */ new PluginKey("richPlaceholder");

/** The box's hint while it is one empty paragraph. */
function placeholderPlugin(text: () => string | undefined): Plugin {
  return new Plugin({
    key: placeholderKey,
    props: {
      decorations(state) {
        const words = text();
        const doc = state.doc;
        const first = doc.firstChild;
        if (!words || doc.childCount !== 1 || !first || first.content.size > 0) return null;
        return DecorationSet.create(doc, [
          Decoration.node(0, first.nodeSize, { class: "rt-empty", "data-placeholder": words }),
        ]);
      },
    },
  });
}

const numbersKey = /* @__PURE__ */ new PluginKey("richNumbers");

/** Numbered items show their number (`data-n`, drawn by rich.css), counted per list and level. */
const numbersPlugin = /* @__PURE__ */ new Plugin({
  key: numbersKey,
  props: {
    decorations(state) {
      const paragraphs: { node: PMNode; pos: number }[] = [];
      state.doc.forEach((node, pos) => {
        paragraphs.push({ node, pos });
      });
      const numbers = listNumbers(paragraphs.map((p) => p.node.attrs));
      const found: Decoration[] = [];
      paragraphs.forEach(({ node, pos }, i) => {
        const n = numbers[i];
        if (n !== null && n !== undefined)
          found.push(Decoration.node(pos, pos + node.nodeSize, { "data-n": String(n) }));
      });
      return found.length ? DecorationSet.create(state.doc, found) : null;
    },
  },
});

export function RichTextEditor({
  fragment,
  label,
  readOnly = false,
  awareness,
  undoManager,
  placeholder,
  className,
  style,
  focusAt,
  ref,
  ...rest
}: RichTextProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const format = useRef<RichFormat>(NO_FORMAT);
  // What changes between renders is read through here, so the editor isn't made again for a new callback.
  const latest = useRef({ placeholder, label, readOnly, ...rest });
  useLayoutEffect(() => {
    latest.current = { placeholder, label, readOnly, ...rest };
  });
  // Read once, as the box opens.
  const focusFirst = useRef(focusAt);

  useImperativeHandle(
    ref,
    () => ({
      run(command) {
        const v = view.current;
        if (!v) return false;
        const done = command(v.state, v.dispatch, v);
        v.focus();
        return done;
      },
      focus() {
        view.current?.focus();
      },
      format: () => format.current,
      view: () => view.current,
    }),
    [],
  );

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    // What the person types reaches the document as y-prosemirror's own transactions (origin `ySyncPluginKey`), each
    // inside its lock, so its observer never draws the person's own keys back (that would break an accent being
    // composed). The file's undo takes them back with everything else the person did (ADR 0196 §6): it tracks that
    // origin beside `LOCAL`. Only this person's typing has it; others' arrive with the connection's origin.
    if (undoManager && !undoManager.trackedOrigins.has(ySyncPluginKey)) undoManager.trackedOrigins.add(ySyncPluginKey);
    const undo = undoManager ? undoWith(undoManager) : undoCommand;
    const redo = undoManager ? redoWith(undoManager) : redoCommand;
    const plugins: Plugin[] = [
      ySyncPlugin(fragment),
      ...(awareness
        ? [
            richCursors({
              awareness,
              look: (clientId, user) =>
                latest.current.look?.(clientId, { kind: user.kind === "agent" ? "agent" : "person", id: user.id }) ??
                null,
              broadcast: !readOnly,
            }),
          ]
        : []),
      undoManager ? richUndo(undoManager) : yUndoPlugin({ trackedOrigins: [LOCAL] }),
      ...richKeymap({
        undo,
        redo,
        onLink: () => latest.current.onLink?.(),
        onEscape: () => latest.current.onEscape?.(),
      }),
      richInputRules(),
      placeholderPlugin(() => latest.current.placeholder),
      numbersPlugin,
    ];
    const tell = (state: EditorState) => {
      const next = richFormat(state);
      if (sameFormat(next, format.current)) return;
      format.current = next;
      latest.current.onFormat?.(next);
    };
    const editor: EditorView = new EditorView(el, {
      state: EditorState.create({ schema: richSchema, plugins }),
      editable: () => !latest.current.readOnly,
      attributes: () => ({
        class: "rt rt-editor",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": latest.current.label,
        ...(latest.current.readOnly ? { "aria-readonly": "true" } : {}),
      }),
      // `this` is the view: a plugin may dispatch while the view is still being made, before `editor` is set.
      dispatchTransaction(this: EditorView, tr) {
        this.updateState(this.state.apply(tr));
        if (!latest.current.readOnly) tell(this.state);
      },
      handleDOMEvents: {
        // The desktop app's Edit menu sends undo and redo this way.
        beforeinput(v, event) {
          const input = event as InputEvent;
          if (input.inputType === "historyUndo" || input.inputType === "historyRedo") {
            event.preventDefault();
            (input.inputType === "historyUndo" ? undo : redo)(v.state, v.dispatch, v);
            return true;
          }
          return false;
        },
      },
    });
    view.current = editor;
    richViews.set(editor.dom, editor);
    const first = focusFirst.current;
    if (first && !readOnly) {
      let selection: Selection | null = null;
      if (first === "end") selection = Selection.atEnd(editor.state.doc);
      else if (first === "all") selection = TextSelection.create(editor.state.doc, 0, editor.state.doc.content.size);
      else {
        try {
          const at = editor.posAtCoords({ left: first.x, top: first.y });
          if (at) selection = TextSelection.create(editor.state.doc, at.pos);
        } catch {
          // No layout (a test's page): the end, then.
        }
        selection ??= Selection.atEnd(editor.state.doc);
      }
      if (selection) editor.dispatch(editor.state.tr.setSelection(selection));
      editor.focus();
      tell(editor.state);
    }
    return () => {
      richViews.delete(editor.dom);
      editor.destroy();
      if (view.current === editor) view.current = null;
    };
  }, [fragment, awareness, undoManager, readOnly]);

  return <div ref={host} className={cx("rt-host", className)} style={style} />;
}
