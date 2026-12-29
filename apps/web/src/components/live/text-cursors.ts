import { type PeerState, readPeerState } from "@dougbot/live/awareness";
import type { Node as PMNode } from "prosemirror-model";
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
type RelPosId = { client?: unknown; clock?: unknown };
type RelPosJson = { type?: RelPosId | null; tname?: unknown; item?: RelPosId | null; assoc?: unknown };

interface CachedPeerCursor {
  rawAnchor: unknown;
  rawHead: unknown;
  ydoc: Y.Doc;
  type: Y.XmlFragment;
  mapping: Mapping;
  absAnchor: number | null;
  absHead: number | null;
}

const peerPositionCache = new WeakMap<PMNode, Map<number, CachedPeerCursor>>();

function sameRelPosId(a: RelPosId | null | undefined, b: RelPosId | null | undefined): boolean {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (!a || !b) return false;
  return a.client === b.client && a.clock === b.clock;
}

function sameRelPos(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const x = a as RelPosJson;
  const y = b as RelPosJson;
  return (
    (x.assoc ?? 0) === (y.assoc ?? 0) &&
    (x.tname ?? null) === (y.tname ?? null) &&
    sameRelPosId(x.type, y.type) &&
    sameRelPosId(x.item, y.item)
  );
}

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
  const ydoc = ystate.doc;
  const ytype = ystate.type;
  const mapping = ystate.binding.mapping;
  // ProseMirror documents are immutable: a peer's decoded offsets stay valid while `state.doc` and its Yjs mapping do.
  let cache = peerPositionCache.get(state.doc);
  if (!cache || ystate.isChangeOrigin) {
    cache = new Map();
    peerPositionCache.set(state.doc, cache);
  }
  const peerCache = cache;
  const position = (value: unknown) =>
    relativePositionToAbsolutePosition(ydoc, ytype, Y.createRelativePositionFromJSON(value), mapping);
  function resolveCursor(clientId: number, cursor: Cursor): { anchor: number | null; head: number | null } {
    const cached = peerCache.get(clientId);
    if (
      cached &&
      cached.ydoc === ydoc &&
      cached.type === ytype &&
      cached.mapping === mapping &&
      sameRelPos(cached.rawAnchor, cursor.anchor) &&
      sameRelPos(cached.rawHead, cursor.head)
    ) {
      return { anchor: cached.absAnchor, head: cached.absHead };
    }
    let absAnchor: number | null = null;
    let absHead: number | null = null;
    try {
      absAnchor = position(cursor.anchor);
      absHead = sameRelPos(cursor.anchor, cursor.head) ? absAnchor : position(cursor.head);
    } catch {
      absAnchor = null;
      absHead = null;
    }
    peerCache.set(clientId, {
      rawAnchor: cursor.anchor,
      rawHead: cursor.head,
      ydoc,
      type: ytype,
      mapping,
      absAnchor,
      absHead,
    });
    return { anchor: absAnchor, head: absHead };
  }
  function addCursor(
    clientId: number,
    cursor: Cursor,
    key: string,
    caret: () => HTMLElement,
    selection: DecorationAttrs,
  ) {
    const resolved = resolveCursor(clientId, cursor);
    let anchor = resolved.anchor;
    let head = resolved.head;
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
  const states = awareness.getStates();
  states.forEach((raw, clientId) => {
    if (clientId === awareness.clientID) return;
    const peer = readPeerState(raw);
    if (!peer) return;
    const cursor = peer.cursorPm as Cursor | null | undefined;
    draw(
      peer,
      clientId,
      cursor?.anchor && cursor.head
        ? (key, caret, selection) => addCursor(clientId, cursor, key, caret, selection)
        : null,
      found,
    );
  });
  if (peerCache.size > states.size) {
    for (const id of peerCache.keys()) {
      if (!states.has(id)) peerCache.delete(id);
    }
  }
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
      let lastFocused: boolean | null = null;
      let sent: {
        anchor: number;
        head: number;
        doc: PMNode;
        cursorPm: Cursor | null | undefined;
      } | null = null;
      const hasRemote = (ids: unknown) => Array.isArray(ids) && ids.some((id) => id !== awareness.clientID);
      const redraw = (changes?: { added?: unknown; updated?: unknown; removed?: unknown }) => {
        // Local awareness writes only change our own clientID, which peerDecorations skips.
        if (
          changes &&
          typeof changes === "object" &&
          "added" in changes &&
          "updated" in changes &&
          "removed" in changes &&
          !hasRemote(changes.added) &&
          !hasRemote(changes.updated) &&
          !hasRemote(changes.removed)
        ) {
          return;
        }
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
        const focused = view.hasFocus();
        lastFocused = focused;
        const current = (awareness.getLocalState() ?? {}) as { cursorPm?: Cursor | null };
        if (focused) {
          const { anchor, head } = view.state.selection;
          const doc = view.state.doc;
          if (
            sent &&
            sent.anchor === anchor &&
            sent.head === head &&
            sent.doc === doc &&
            current.cursorPm === sent.cursorPm
          ) {
            return;
          }
          const mapping = ystate.binding.mapping;
          const a = absolutePositionToRelativePosition(anchor, ystate.type, mapping);
          const h = anchor === head ? a : absolutePositionToRelativePosition(head, ystate.type, mapping);
          const was = current.cursorPm;
          const same =
            was?.anchor &&
            was.head &&
            Y.compareRelativePositions(Y.createRelativePositionFromJSON(was.anchor), a) &&
            Y.compareRelativePositions(Y.createRelativePositionFromJSON(was.head), h);
          if (!same) {
            const next = {
              anchor: Y.relativePositionToJSON(a),
              head: Y.relativePositionToJSON(h),
            };
            awareness.setLocalStateField("cursorPm", next);
            sent = { anchor, head, doc, cursorPm: next };
          } else {
            sent = { anchor, head, doc, cursorPm: was };
          }
        } else {
          sent = null;
          if (current.cursorPm?.anchor && ownsCaret(ystate, current.cursorPm.anchor)) {
            awareness.setLocalStateField("cursorPm", null);
          }
        }
      };
      awareness.on("change", redraw);
      if (broadcast) {
        view.dom.addEventListener("focusin", send);
        view.dom.addEventListener("focusout", send);
      }
      return {
        update(_view, prevState) {
          if (!broadcast) return;
          if (
            lastFocused !== null &&
            lastFocused === view.hasFocus() &&
            prevState.doc === view.state.doc &&
            prevState.selection.eq(view.state.selection)
          ) {
            return;
          }
          send();
        },
        destroy() {
          alive = false;
          awareness.off("change", redraw);
          if (broadcast) {
            view.dom.removeEventListener("focusin", send);
            view.dom.removeEventListener("focusout", send);
          }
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
