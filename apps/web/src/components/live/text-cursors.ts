import { type PeerState, readPeerState } from "@dougbot/live/awareness";
import { type EditorState, Plugin, type PluginKey } from "prosemirror-state";
import { Decoration, type DecorationAttrs, DecorationSet, type EditorView } from "prosemirror-view";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from "y-prosemirror";
import type { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

interface SyncState {
  doc: Y.Doc;
  type: Y.XmlFragment;
  binding: { mapping: Mapping } | null;
  snapshot: unknown;
  prevSnapshot: unknown;
  isChangeOrigin?: boolean;
}

type Mapping = Parameters<typeof relativePositionToAbsolutePosition>[3];

function syncState(state: EditorState): SyncState | null {
  return (ySyncPluginKey.getState(state) as SyncState | undefined) ?? null;
}

type Cursor = { anchor?: unknown; head?: unknown };
type DrawCursor = (key: string, caret: () => HTMLElement, selection: DecorationAttrs) => void;

/** Resolve a peer's relative positions only if the editor chooses to draw their cursor. */
export function peerDecorations(
  state: EditorState,
  awareness: Awareness,
  draw: (peer: PeerState, clientId: number, cursor: DrawCursor | null, found: Decoration[]) => void,
): DecorationSet {
  const ystate = syncState(state);
  if (!ystate?.binding || ystate.snapshot != null || ystate.prevSnapshot != null || ystate.binding.mapping.size === 0) {
    return DecorationSet.empty;
  }
  const found: Decoration[] = [];
  const max = Math.max(state.doc.content.size - 1, 0);
  const mapping = ystate.binding.mapping;
  const position = (value: unknown) =>
    relativePositionToAbsolutePosition(ystate.doc, ystate.type, Y.createRelativePositionFromJSON(value), mapping);
  function addCursor(cursor: Cursor, key: string, caret: () => HTMLElement, selection: DecorationAttrs) {
    let anchor: number | null;
    let head: number | null;
    try {
      anchor = position(cursor.anchor);
      head = position(cursor.head);
    } catch {
      return;
    }
    // A caret in another text box of the same file reads as null here.
    if (anchor === null || head === null) return;
    anchor = Math.min(anchor, max);
    head = Math.min(head, max);
    found.push(Decoration.widget(head, caret, { key, side: 10 }));
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    if (from < to) {
      found.push(Decoration.inline(from, to, selection, { inclusiveEnd: true, inclusiveStart: false }));
    }
  }
  awareness.getStates().forEach((raw, clientId) => {
    if (clientId === awareness.clientID) return;
    const peer = readPeerState(raw);
    if (!peer) return;
    const cursor = peer.cursorPm as Cursor | null | undefined;
    draw(peer, clientId, cursor?.anchor && cursor.head ? addCursor.bind(null, cursor) : null, found);
  });
  return DecorationSet.create(state.doc, found);
}

/** Only clear our own caret. Another editor may have taken over since we lost focus. */
function ownsCaret(ystate: SyncState, anchor: unknown): boolean {
  try {
    const at = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(anchor), ystate.doc);
    if (!at) return false;
    for (let type: Y.AbstractType<unknown> | null = at.type; type; ) {
      if (type === ystate.type) return true;
      const parent: unknown = type._item?.parent;
      type = parent instanceof Y.AbstractType ? parent : null;
    }
  } catch {
    return false;
  }
  return false;
}

/** Both editors exchange the same Yjs cursor and coalesce awareness changes once per frame. */
export function cursorPlugin(
  key: PluginKey<DecorationSet>,
  awareness: Awareness,
  broadcast: boolean,
  decorations: (state: EditorState) => DecorationSet,
): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: (_, state) => decorations(state),
      apply(tr, previous, _old, state) {
        const ystate = syncState(state);
        if (ystate?.isChangeOrigin || tr.getMeta(key)) return decorations(state);
        return previous.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations: (state) => key.getState(state),
    },
    view(view: EditorView) {
      let alive = true;
      let queued = false;
      const redraw = () => {
        // Presence comes in bursts: once a frame is enough.
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          if (alive && (view as unknown as { docView?: unknown }).docView) {
            view.dispatch(view.state.tr.setMeta(key, true));
          }
        });
      };
      const send = () => {
        if (!broadcast) return;
        const ystate = syncState(view.state);
        if (!ystate?.binding) return;
        const mapping = ystate.binding.mapping;
        const current = (awareness.getLocalState() ?? {}) as { cursorPm?: Cursor | null };
        if (view.hasFocus()) {
          const { anchor, head } = view.state.selection;
          const a = absolutePositionToRelativePosition(anchor, ystate.type, mapping);
          const h = absolutePositionToRelativePosition(head, ystate.type, mapping);
          const was = current.cursorPm;
          const same =
            was?.anchor &&
            was.head &&
            Y.compareRelativePositions(Y.createRelativePositionFromJSON(was.anchor), a) &&
            Y.compareRelativePositions(Y.createRelativePositionFromJSON(was.head), h);
          if (!same) {
            awareness.setLocalStateField("cursorPm", {
              anchor: Y.relativePositionToJSON(a),
              head: Y.relativePositionToJSON(h),
            });
          }
        } else if (current.cursorPm?.anchor && ownsCaret(ystate, current.cursorPm.anchor)) {
          awareness.setLocalStateField("cursorPm", null);
        }
      };
      awareness.on("change", redraw);
      view.dom.addEventListener("focusin", send);
      view.dom.addEventListener("focusout", send);
      return {
        update: send,
        destroy() {
          alive = false;
          awareness.off("change", redraw);
          view.dom.removeEventListener("focusin", send);
          view.dom.removeEventListener("focusout", send);
          const current = (awareness.getLocalState() ?? {}) as { cursorPm?: Cursor | null };
          const ystate = syncState(view.state);
          if (broadcast && ystate && current.cursorPm?.anchor && ownsCaret(ystate, current.cursorPm.anchor)) {
            awareness.setLocalStateField("cursorPm", null);
          }
        },
      };
    },
  });
}
