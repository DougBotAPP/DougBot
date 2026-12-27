import type { EditorView } from "prosemirror-view";

/** Each open box's view by its editable element (see `richViewOf`). */
export const richViews = /* @__PURE__ */ new WeakMap<Element, EditorView>();

/**
 * The editor of a rich text box from its element (the `.rt-editor`, or anything inside it): for a toolbar that only
 * has the page to go by, and for tests that type as ProseMirror does. Null when the box isn't open.
 */
export function richViewOf(el: Element | null): EditorView | null {
  const editor = el?.closest(".rt-editor");
  return editor ? (richViews.get(editor) ?? null) : null;
}
