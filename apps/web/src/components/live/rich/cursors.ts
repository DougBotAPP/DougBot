import { type Plugin, PluginKey } from "prosemirror-state";
import type { DecorationSet } from "prosemirror-view";
import type { Awareness } from "y-protocols/awareness";
import { cursorPlugin, peerDecorations } from "../text-cursors";

/**
 * Other people's carets and selections inside a text box (ADR 0196 §5), drawn in their color with their name, and
 * this person's own caret sent to them. It is y-prosemirror's cursor plugin with three differences that matter here:
 * the caret travels in the presence field `cursorPm` (the field `cursor` is the pointer over a slide or a canvas),
 * names and colors come from the people and agents of the workspace rather than from what a client claims, and the
 * presence of others is never written to.
 */

export interface CaretLook {
  name: string;
  color: string;
}

export const richCursorsKey = /* @__PURE__ */ new PluginKey<DecorationSet>("richCursors");

/** The caret element: a thin bar in the person's color and their name above it (shown on hover, rich.css). */
function caretElement(look: CaretLook): HTMLElement {
  const caret = document.createElement("span");
  caret.className = "rt-caret";
  caret.style.setProperty("--peer", look.color);
  const name = document.createElement("span");
  name.className = "rt-caret__name";
  name.textContent = look.name;
  caret.append("⁠", name, "⁠");
  return caret;
}

export interface RichCursorsOptions {
  awareness: Awareness;
  /** A peer's name and color (null: don't show them, a person who hides their presence). */
  look: (clientId: number, user: { kind: string; id: string }) => CaretLook | null;
  /** Send this person's caret (false in a box they can only read). */
  broadcast: boolean;
}

export function richCursors({ awareness, look, broadcast }: RichCursorsOptions): Plugin<DecorationSet> {
  return cursorPlugin(richCursorsKey, awareness, broadcast, (state) =>
    peerDecorations(state, awareness, (peer, clientId, drawCursor) => {
      if (!drawCursor) return;
      const seen = look(clientId, peer.user);
      if (!seen) return;
      drawCursor(`${clientId}:${seen.color}`, () => caretElement(seen), {
        class: "rt-peer-sel",
        style: `--peer: ${seen.color}`,
      });
    }),
  );
}
