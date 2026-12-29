import type { PeerUser } from "@dougbot/live/awareness";
import type { Node as PMNode } from "prosemirror-model";
import { type EditorState, type Plugin, PluginKey } from "prosemirror-state";
import { Decoration, type DecorationSet } from "prosemirror-view";
import type { Awareness } from "y-protocols/awareness";
import { cursorPlugin, peerDecorations } from "../text-cursors";

/**
 * Who else is writing in the document (ADR 0196 §5, ADR 0200): a person's caret in their color with their name on a
 * flag, their selection tinted; an agent's caret with its face and name (the `lf-cur__who` tag of its pointer
 * elsewhere) at the end of the blocks it works on, those blocks lit in its color while it writes. People's carets
 * travel in the presence field `cursorPm` (y-prosemirror's relative positions, as in rich text); agents say the blocks
 * (`sel.document`) and what they do (`activity`). Names and colors come from the workspace (`look`), never from what a
 * client claims, and the presence of others is never written to.
 */

export interface DocCaretLook {
  name: string;
  color: string;
  /** Words on `color`. */
  onColor: string;
}

export const docPresenceKey = new PluginKey<DecorationSet>("docPresence");

/** A person's caret: a bar in their color, their name on a flag over it. */
function personCaret(look: DocCaretLook, clientId: number): HTMLElement {
  const caret = document.createElement("span");
  caret.className = "lf-doc-caret";
  caret.dataset.client = String(clientId);
  caret.style.setProperty("--peer", look.color);
  caret.style.setProperty("--peer-on", look.onColor);
  const name = document.createElement("span");
  name.className = "lf-doc-caret__tag";
  name.textContent = look.name;
  caret.append("⁠", name, "⁠");
  return caret;
}

export interface DocPresenceOptions {
  awareness: Awareness;
  /** A peer's name and colors (null: don't show them, a person who hides their presence). */
  look: (user: PeerUser) => DocCaretLook | null;
  /**
   * The element an agent's caret is drawn in, by its presence id: the editor fills it with the agent's face and name
   * (a React portal), and keeps it across redraws.
   */
  agentCaret: (clientId: number) => HTMLElement;
  /** Send this person's caret (false where they can only read). */
  broadcast: boolean;
}

const blocksByIdCache = new WeakMap<PMNode, ReadonlyMap<string, { node: PMNode; pos: number }>>();

/** The top-level blocks by id, with where each starts. */
export function blocksById(doc: PMNode): ReadonlyMap<string, { node: PMNode; pos: number }> {
  const cached = blocksByIdCache.get(doc);
  if (cached) return cached;
  const map = new Map<string, { node: PMNode; pos: number }>();
  doc.forEach((node, pos) => {
    const id = node.attrs.id;
    if (typeof id === "string") map.set(id, { node, pos });
  });
  blocksByIdCache.set(doc, map);
  return map;
}

function decorations(state: EditorState, options: DocPresenceOptions): DecorationSet {
  const { awareness, look } = options;
  let blocks: ReadonlyMap<string, { node: PMNode; pos: number }> | null = null;
  return peerDecorations(state, awareness, (peer, clientId, drawCursor, found) => {
    const seen = look(peer.user);
    if (!seen) return;
    const agent = peer.user.kind === "agent";
    const style = `--peer: ${seen.color}; --peer-on: ${seen.onColor}`;
    if (drawCursor) {
      drawCursor(
        `${clientId}:${seen.color}:${seen.name}`,
        () => (agent ? options.agentCaret(clientId) : personCaret(seen, clientId)),
        { class: "lf-doc-peer-sel", style },
      );
      return;
    }
    // An agent at work says which blocks: they light up while it writes, its caret at the end of the last one.
    const ids = agent ? peer.sel?.document : undefined;
    if (!ids?.length) return;
    blocks ??= blocksById(state.doc);
    const at = ids.map((id) => blocks?.get(id)).filter((b): b is { node: PMNode; pos: number } => !!b);
    const last = at[at.length - 1];
    if (!last) return;
    if (peer.mode === "editing") {
      for (const b of at) {
        found.push(Decoration.node(b.pos, b.pos + b.node.nodeSize, { class: "lf-doc-agent-block", style }));
      }
    }
    const end = last.node.isTextblock ? last.pos + last.node.nodeSize - 1 : last.pos + last.node.nodeSize;
    found.push(
      Decoration.widget(end, () => options.agentCaret(clientId), {
        key: `agent:${clientId}`,
        side: last.node.isTextblock ? 10 : 1,
      }),
    );
  });
}

export function docPresence(options: DocPresenceOptions): Plugin<DecorationSet> {
  return cursorPlugin(docPresenceKey, options.awareness, options.broadcast, (state) => decorations(state, options));
}
