import type { PeerUser } from "@dougbot/live/awareness";
import type { Command } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { type CSSProperties, lazy, type Ref, Suspense } from "react";
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";
import type { RichFormat } from "./commands";
import type { CaretLook } from "./cursors";
import "./rich.css";

export { richViewOf } from "./rich-views";

/**
 * A rich text box people and agents edit together (ADR 0196 §2, §5): ProseMirror bound to the box's `Y.XmlFragment`
 * through y-prosemirror. Every change typed here is the person's own (their undo takes it back, as it takes back
 * moving the box, and never what someone else typed), other people's carets show in their color with their name, and
 * this person's caret goes to them in the presence field `cursorPm`. Slides and the canvas mount one while a box is
 * being edited and draw `RichView` the rest of the time.
 */

export interface RichTextHandle {
  /** Runs a command of `./commands` on the text (the toolbar's buttons); false when it didn't apply. */
  run(command: Command): boolean;
  focus(): void;
  format(): RichFormat;
  /** ProseMirror's view, while mounted. */
  view(): EditorView | null;
}

export interface RichTextProps {
  fragment: Y.XmlFragment;
  /** The box's name for screen readers ("Título", "Texto"). */
  label: string;
  readOnly?: boolean;
  /** The file's presence: others' carets in, this person's caret out. */
  awareness?: Awareness | null;
  /** A peer's name and color, or null to leave them out. */
  look?: (clientId: number, user: PeerUser) => CaretLook | null;
  /** The file's undo (`room.undo`); without one the box keeps an undo of its own. */
  undoManager?: Y.UndoManager | null;
  /** Shown while the box is empty. */
  placeholder?: string;
  className?: string;
  style?: CSSProperties;
  /** Where the caret goes as the box opens: under a point of the page (the double click), at the end, or all. */
  focusAt?: { x: number; y: number } | "end" | "all" | null;
  /** What is on where the caret is, each time it changes (the toolbar's pressed buttons). */
  onFormat?: (format: RichFormat) => void;
  /** ⌘K. */
  onLink?: () => void;
  /** Esc. */
  onEscape?: () => void;
  ref?: Ref<RichTextHandle>;
}

const LazyRichTextEditor = /* @__PURE__ */ lazy(() =>
  import("./RichTextEditor").then((m) => ({ default: m.RichTextEditor })),
);

export function RichText(props: RichTextProps) {
  return (
    <Suspense fallback={null}>
      <LazyRichTextEditor {...props} />
    </Suspense>
  );
}
