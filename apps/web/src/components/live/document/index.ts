/**
 * Documents (ADR 0200) on the web: the editor of a document's page (the Wiki's look, everyone writing at once), its
 * schema and commands. Covers draw from `DocCover` (no editor in it), which the Drive and messages load alone.
 */
import type { EditorView } from "prosemirror-view";
import { createElement, lazy, Suspense } from "react";
import type { LiveEditorProps } from "../editor";

let loadedDocumentEditor: typeof import("./DocumentEditor") | null = null;

const LazyDocumentEditor = lazy(() =>
  import("./DocumentEditor").then((m) => {
    loadedDocumentEditor = m;
    return { default: m.DocumentEditor };
  }),
);

export function DocumentEditor(props: LiveEditorProps) {
  return createElement(Suspense, { fallback: null }, createElement(LazyDocumentEditor, props));
}

/** The editor of a document from its element (null before the lazy editor chunk has mounted). */
export function docViewOf(el: Element | null): EditorView | null {
  return loadedDocumentEditor ? loadedDocumentEditor.docViewOf(el) : null;
}

export {
  type DocFormat,
  type DocStyle,
  docFormat,
  insertDocTable,
  setDocStyle,
  tableAt,
} from "./commands";
export { docSchema } from "./schema";
