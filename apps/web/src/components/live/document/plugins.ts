import { newId } from "@dougbot/live";
import { isBlockId } from "@dougbot/live/document";
import type { Node as PMNode } from "prosemirror-model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "prosemirror-state";
import { AddMarkStep, RemoveMarkStep, ReplaceStep } from "prosemirror-transform";
import { Decoration, DecorationSet } from "prosemirror-view";
import { ySyncPluginKey } from "y-prosemirror";
import { listNumbers } from "../rich/schema";
import { N } from "./schema";

/**
 * The document editor's own plugins (ADR 0200): every top-level block keeps an id of its own, numbered items show
 * their numbers, an empty document shows its hint, and a part of the document a message pointed at lights up a moment.
 */

/** A change that came in from the document (someone else's, an agent's, or this person's undo), not typed here. */
const fromDocument = (tr: Transaction) =>
  (tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin === true;

interface DirtyBlock {
  index: number;
  pos: number;
  node: PMNode;
}

/**
 * What a pure inline transaction touched (null when structure, block attributes, or multi-block spans changed).
 * Cached per transaction so `blockIds`, `listNumbering` and `commentMarks` classify each edit once.
 */
interface InlineEdit {
  /** False when only inline marks changed (positions and plain text stayed identical). */
  textChanged: boolean;
  /** True when an inline edit happened inside a quote or a table cell (depth >= 2). */
  hasNested: boolean;
  /** Top-level blocks touched by text/inline edits, sorted by ascending index. */
  dirty: readonly DirtyBlock[];
}

const inlineEditCache = new WeakMap<Transaction, InlineEdit | null>();

function inlineEditInfo(tr: Transaction): InlineEdit | null {
  const cached = inlineEditCache.get(tr);
  if (cached !== undefined) return cached;
  const info = analyzeInlineEdit(tr);
  inlineEditCache.set(tr, info);
  return info;
}

function analyzeInlineEdit(tr: Transaction): InlineEdit | null {
  if (!tr.docChanged) return { textChanged: false, hasNested: false, dirty: [] };
  let textChanged = false;
  let hasNested = false;
  let singleIndex = -1;
  let singlePos = 0;
  let dirtyMap: Map<number, number> | null = null;
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    const before = tr.docs[i];
    if (!step || !before) return null;
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) continue;
    if (step instanceof ReplaceStep) {
      if (step.slice.openStart !== 0 || step.slice.openEnd !== 0) return null;
      const content = step.slice.content;
      for (let c = 0; c < content.childCount; c++) {
        if (!content.child(c).isInline) return null;
      }
      const $from = before.resolve(step.from);
      const $to = before.resolve(step.to);
      if (!$from.parent.isTextblock || !$from.sameParent($to)) return null;
      textChanged = true;
      if ($from.depth >= 2) hasNested = true;
      const index = $from.index(0);
      if (dirtyMap) {
        if (!dirtyMap.has(index)) dirtyMap.set(index, tr.mapping.slice(i).map($from.before(1), -1));
      } else if (singleIndex === -1) {
        singleIndex = index;
        singlePos = tr.mapping.slice(i).map($from.before(1), -1);
      } else if (singleIndex !== index) {
        dirtyMap = new Map<number, number>([
          [singleIndex, singlePos],
          [index, tr.mapping.slice(i).map($from.before(1), -1)],
        ]);
      }
      continue;
    }
    return null;
  }
  if (dirtyMap) {
    const dirty: DirtyBlock[] = [...dirtyMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, pos]) => ({ index, pos, node: tr.doc.child(index) }));
    return { textChanged, hasNested, dirty };
  }
  if (singleIndex >= 0) {
    return { textChanged, hasNested, dirty: [{ index: singleIndex, pos: singlePos, node: tr.doc.child(singleIndex) }] };
  }
  return { textChanged, hasNested, dirty: [] };
}

/** The span of the final document the transactions touched (null: nothing changed). */
function touched(trs: readonly Transaction[]): [number, number] | null {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  trs.forEach((tr, t) => {
    tr.mapping.maps.forEach((map, i) => {
      map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        const rest = tr.mapping.slice(i + 1);
        let a = rest.map(newStart, -1);
        let b = rest.map(newEnd, 1);
        for (let k = t + 1; k < trs.length; k++) {
          const later = trs[k];
          if (!later) continue;
          a = later.mapping.map(a, -1);
          b = later.mapping.map(b, 1);
        }
        lo = Math.min(lo, a);
        hi = Math.max(hi, b);
      });
    });
  });
  return lo <= hi ? [lo, hi] : null;
}

const blockIdsKey = new PluginKey("docBlockIds");
/** Documents whose top-level blocks already carry valid, unique ids (immutable `PMNode` identity). */
const cleanBlockIdDocs = new WeakSet<PMNode>();

/**
 * Block ids (ADR 0200): after a change typed here, a top-level block without an id, or with one an earlier block
 * has (a split, a paste, a copy), gets a new one, and a block that went inside a quote or a table drops its own (only
 * top-level blocks are named). Changes that come in from the document are left alone: whoever made them names their
 * blocks, and the server names any left without one.
 */
export function blockIds(): Plugin {
  return new Plugin({
    key: blockIdsKey,
    appendTransaction(trs, oldState, state) {
      if (trs.every((t) => t.getMeta(blockIdsKey))) return null;
      const typed = trs.filter((tr) => tr.docChanged && !fromDocument(tr));
      if (!typed.length) return null;
      if (cleanBlockIdDocs.has(oldState.doc)) {
        let allInline = true;
        let hasNested = false;
        for (const t of trs) {
          if (!t.docChanged) continue;
          const info = inlineEditInfo(t);
          if (!info) {
            allInline = false;
            break;
          }
          if (info.hasNested) hasNested = true;
        }
        if (allInline) {
          if (!hasNested) {
            cleanBlockIdDocs.add(state.doc);
            return null;
          }
          const tr = state.tr;
          const span = touched(typed);
          if (span) {
            const [from, to] = span;
            state.doc.nodesBetween(Math.max(0, from), Math.min(state.doc.content.size, to), (node, pos, parent) => {
              if (parent !== state.doc && node.attrs.id != null && "id" in node.attrs)
                tr.setNodeAttribute(pos, "id", null);
              return node.isBlock && !node.isTextblock;
            });
          }
          cleanBlockIdDocs.add(tr.docChanged ? tr.doc : state.doc);
          return tr.docChanged ? tr.setMeta("addToHistory", false).setMeta(blockIdsKey, true) : null;
        }
      }
      const tr = state.tr;
      const seen = new Set<string>();
      state.doc.forEach((node, offset) => {
        if (!("id" in node.attrs)) return;
        const id = node.attrs.id as unknown;
        if (isBlockId(id) && !seen.has(id)) {
          seen.add(id);
          return;
        }
        let next = newId();
        while (seen.has(next)) next = newId();
        seen.add(next);
        tr.setNodeAttribute(offset, "id", next);
      });
      const span = touched(typed);
      if (span) {
        const [from, to] = span;
        state.doc.nodesBetween(Math.max(0, from), Math.min(state.doc.content.size, to), (node, pos, parent) => {
          if (parent !== state.doc && node.attrs.id != null && "id" in node.attrs) tr.setNodeAttribute(pos, "id", null);
          return node.isBlock && !node.isTextblock;
        });
      }
      cleanBlockIdDocs.add(tr.docChanged ? tr.doc : state.doc);
      return tr.docChanged ? tr.setMeta("addToHistory", false).setMeta(blockIdsKey, true) : null;
    },
  });
}

// ── Numbers ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The numbers of numbered items, per container (the page, a quote, a table's cell), as node decorations. */
function numberDecorations(doc: PMNode): DecorationSet {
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

/** Numbered items show their number (`data-n`, drawn by document.css), counted per list and level. */
export function listNumbering(): Plugin<DecorationSet> {
  const key = new PluginKey<DecorationSet>("docNumbers");
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: (_, state) => numberDecorations(state.doc),
      apply: (tr, old, _before, state) => {
        if (!tr.docChanged) return old;
        const inline = inlineEditInfo(tr);
        if (inline) {
          if (!inline.textChanged || old === DecorationSet.empty) return old;
          return old.map(tr.mapping, tr.doc);
        }
        return numberDecorations(state.doc);
      },
    },
    props: { decorations: (state) => key.getState(state) },
  });
}

// ── Hint ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The document's hint while it is one empty paragraph. */
export function emptyHint(text: () => string | undefined): Plugin {
  return new Plugin({
    key: new PluginKey("docHint"),
    props: {
      decorations(state) {
        const words = text();
        const first = state.doc.firstChild;
        if (!words || state.doc.childCount !== 1 || !first || first.type !== N.paragraph || first.content.size > 0)
          return null;
        return DecorationSet.create(state.doc, [
          Decoration.node(0, first.nodeSize, { class: "lf-doc__empty", "data-placeholder": words }),
        ]);
      },
    },
  });
}

// ── A part shown ───────────────────────────────────────────────────────────────────────────────────────────────────

export const revealKey = new PluginKey<DecorationSet>("docReveal");

/** What `revealKey`'s meta says: light up a span (or a whole block), or put the light out. */
export type RevealMeta = { from: number; to: number; block: boolean } | null;

/** The part of the document a message pointed at, lit until the next `null` (the editor puts it out after a while). */
export function revealLight(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: revealKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, old) {
        const meta = tr.getMeta(revealKey) as RevealMeta | undefined;
        if (meta === undefined) return old.map(tr.mapping, tr.doc);
        if (meta === null) return DecorationSet.empty;
        const deco = meta.block
          ? Decoration.node(meta.from, meta.to, { class: "lf-doc__reveal" })
          : Decoration.inline(meta.from, meta.to, { class: "lf-doc__reveal" });
        return DecorationSet.create(tr.doc, [deco]);
      },
    },
    props: { decorations: (state) => revealKey.getState(state) },
  });
}

export const commentKey = new PluginKey<DecorationSet>("docComments");

/** An open comment on the document (doug-0152): the message, its quoted words and their block. */
export interface DocComment {
  id: string;
  text: string;
  block?: string;
  /** What the comment says, for the mark's tooltip. */
  title: string;
}

interface CommentMatch {
  comment: DocComment;
  words: string;
  /** Top-level index of `comment.block`, or -1 when unset or not in the document. */
  ownBlockIndex: number;
  /** Top-level index currently holding the match, or -1 when unmatched. */
  blockIndex: number;
  inOwnBlock: boolean;
  from: number;
  to: number;
}

interface CommentCache {
  doc: PMNode;
  comments: readonly DocComment[];
  set: DecorationSet;
  matches: CommentMatch[];
  hasDuplicateIds: boolean;
}

function makeCommentDeco(c: DocComment, from: number, to: number): Decoration {
  return Decoration.inline(
    from,
    to,
    { class: "lf-doc__comment", "data-comment": c.id, title: c.title },
    { comment: c.id },
  );
}

/** First top-level block containing `words`, scanning from index 0. */
function findInDocument(doc: PMNode, words: string): { index: number; from: number; to: number } | null {
  for (let i = 0, pos = 0; i < doc.childCount; i++) {
    const node = doc.child(i);
    const hit = findText(node, pos, words);
    if (hit) return { index: i, from: hit.from, to: hit.to };
    pos += node.nodeSize;
  }
  return null;
}

/** Where each comment's words are now: in its block first, else anywhere (the block may have been split since). */
function buildCommentCache(doc: PMNode, comments: readonly DocComment[]): CommentCache {
  let byBlockId: Map<string, { node: PMNode; pos: number; index: number }> | null = null;
  if (comments.some((c) => Boolean(c.block))) {
    byBlockId = new Map();
    doc.forEach((node, pos, index) => {
      const id = node.attrs.id;
      if (typeof id === "string" && !byBlockId?.has(id)) byBlockId?.set(id, { node, pos, index });
    });
  }
  const seenIds = new Set<string>();
  let hasDuplicateIds = false;
  const decos: Decoration[] = [];
  const matches: CommentMatch[] = [];
  for (const c of comments) {
    if (seenIds.has(c.id)) hasDuplicateIds = true;
    else seenIds.add(c.id);
    const words = c.text.replace(/…$/, "");
    const own = c.block && byBlockId ? (byBlockId.get(c.block) ?? null) : null;
    const ownBlockIndex = own ? own.index : -1;
    let hit = own ? findText(own.node, own.pos, words) : null;
    let blockIndex = hit && own ? own.index : -1;
    const inOwnBlock = Boolean(hit && own);
    if (!hit) {
      const anywhere = findInDocument(doc, words);
      if (anywhere) {
        hit = { from: anywhere.from, to: anywhere.to };
        blockIndex = anywhere.index;
      }
    }
    if (hit) {
      decos.push(makeCommentDeco(c, hit.from, hit.to));
      matches.push({ comment: c, words, ownBlockIndex, blockIndex, inOwnBlock, from: hit.from, to: hit.to });
    } else {
      matches.push({ comment: c, words, ownBlockIndex, blockIndex: -1, inOwnBlock: false, from: 0, to: 0 });
    }
  }
  const set = decos.length ? DecorationSet.create(doc, decos) : DecorationSet.empty;
  return { doc, comments, set, matches, hasDuplicateIds };
}

/**
 * Updates comment marks after a pure inline edit: untouched blocks keep their mapped decorations without re-scanning
 * the document, and only dirty blocks (or a comment whose quoted words were broken) are checked.
 */
function updateCommentsInline(tr: Transaction, prev: CommentCache, dirty: readonly DirtyBlock[]): CommentCache {
  const doc = tr.doc;
  const mapped = prev.set.map(tr.mapping, doc);
  const singleDirty = dirty.length === 1 ? (dirty[0] as DirtyBlock) : null;
  const dirtyByIndex = singleDirty ? null : new Map(dirty.map((d) => [d.index, d]));
  const dirtyAt = (index: number): DirtyBlock | undefined =>
    singleDirty ? (singleDirty.index === index ? singleDirty : undefined) : dirtyByIndex?.get(index);

  const toRemove: Decoration[] = [];
  const toAdd: Decoration[] = [];
  const nextMatches: CommentMatch[] = new Array(prev.matches.length);

  for (let i = 0; i < prev.matches.length; i++) {
    const m = prev.matches[i] as CommentMatch;
    if (!m.words.trim()) {
      nextMatches[i] = m;
      continue;
    }

    // Matched in its own block, and that block was not edited: mapping alone kept it exact.
    if (m.inOwnBlock && !dirtyAt(m.blockIndex)) {
      nextMatches[i] = {
        ...m,
        from: tr.mapping.map(m.from, 1),
        to: tr.mapping.map(m.to, -1),
      };
      continue;
    }

    let nextBlockIndex = m.blockIndex;
    let nextInOwn = m.inOwnBlock;
    let nextHit: { from: number; to: number } | null = null;
    let needsDecoCheck = false;

    if (m.blockIndex >= 0 && !dirtyAt(m.blockIndex)) {
      // Matched in a fallback block that was not edited: only its own block or an earlier dirty block could steal it.
      const ownD = m.ownBlockIndex >= 0 ? dirtyAt(m.ownBlockIndex) : undefined;
      if (ownD) {
        const hit = findText(ownD.node, ownD.pos, m.words);
        if (hit) {
          nextBlockIndex = ownD.index;
          nextInOwn = true;
          nextHit = hit;
          needsDecoCheck = true;
        }
      }
      if (!needsDecoCheck) {
        for (const d of dirty) {
          if (d.index >= m.blockIndex) break;
          const hit = findText(d.node, d.pos, m.words);
          if (hit) {
            nextBlockIndex = d.index;
            nextInOwn = false;
            nextHit = hit;
            needsDecoCheck = true;
            break;
          }
        }
      }
      if (!needsDecoCheck) {
        nextMatches[i] = {
          ...m,
          from: tr.mapping.map(m.from, 1),
          to: tr.mapping.map(m.to, -1),
        };
        continue;
      }
    } else if (m.blockIndex === -1) {
      // Unmatched before: only a dirty block can newly contain `words`.
      const ownD = m.ownBlockIndex >= 0 ? dirtyAt(m.ownBlockIndex) : undefined;
      if (ownD) {
        const hit = findText(ownD.node, ownD.pos, m.words);
        if (hit) {
          nextBlockIndex = ownD.index;
          nextInOwn = true;
          nextHit = hit;
          needsDecoCheck = true;
        }
      }
      if (!needsDecoCheck) {
        for (const d of dirty) {
          const hit = findText(d.node, d.pos, m.words);
          if (hit) {
            nextBlockIndex = d.index;
            nextInOwn = false;
            nextHit = hit;
            needsDecoCheck = true;
            break;
          }
        }
      }
      if (!needsDecoCheck) {
        nextMatches[i] = m;
        continue;
      }
    } else {
      // The block holding this comment's match was edited.
      needsDecoCheck = true;
      nextBlockIndex = -1;
      nextInOwn = false;
      const dirtyBlock = dirtyAt(m.blockIndex) as DirtyBlock;
      if (m.inOwnBlock) {
        const hit = findText(dirtyBlock.node, dirtyBlock.pos, m.words);
        if (hit) {
          nextBlockIndex = dirtyBlock.index;
          nextInOwn = true;
          nextHit = hit;
        } else {
          const anywhere = findInDocument(doc, m.words);
          if (anywhere) {
            nextBlockIndex = anywhere.index;
            nextHit = { from: anywhere.from, to: anywhere.to };
          }
        }
      } else {
        const ownD = m.ownBlockIndex >= 0 ? dirtyAt(m.ownBlockIndex) : undefined;
        if (ownD) {
          const hit = findText(ownD.node, ownD.pos, m.words);
          if (hit) {
            nextBlockIndex = ownD.index;
            nextInOwn = true;
            nextHit = hit;
          }
        }
        if (!nextHit) {
          for (const d of dirty) {
            if (d.index > m.blockIndex) break;
            const hit = findText(d.node, d.pos, m.words);
            if (hit) {
              nextBlockIndex = d.index;
              nextHit = hit;
              break;
            }
          }
        }
        if (!nextHit) {
          const anywhere = findInDocument(doc, m.words);
          if (anywhere) {
            nextBlockIndex = anywhere.index;
            nextHit = { from: anywhere.from, to: anywhere.to };
          }
        }
      }
    }

    const oldDecos =
      m.blockIndex >= 0
        ? mapped.find(tr.mapping.map(m.from, -1), tr.mapping.map(m.to, 1), (spec) => spec.comment === m.comment.id)
        : [];
    if (nextHit) {
      const kept = oldDecos.length === 1 && oldDecos[0]?.from === nextHit.from && oldDecos[0]?.to === nextHit.to;
      if (!kept) {
        for (const d of oldDecos) toRemove.push(d);
        toAdd.push(makeCommentDeco(m.comment, nextHit.from, nextHit.to));
      }
      nextMatches[i] = {
        ...m,
        blockIndex: nextBlockIndex,
        inOwnBlock: nextInOwn,
        from: nextHit.from,
        to: nextHit.to,
      };
    } else {
      for (const d of oldDecos) toRemove.push(d);
      nextMatches[i] = { ...m, blockIndex: -1, inOwnBlock: false, from: 0, to: 0 };
    }
  }

  let set = mapped;
  if (toRemove.length) set = set.remove(toRemove);
  if (toAdd.length) set = set.add(doc, toAdd);
  return { doc, comments: prev.comments, set, matches: nextMatches, hasDuplicateIds: false };
}

/**
 * The words open comments point at (doug-0152), marked while their comment is open. The editor hands the comments in
 * through `commentKey`'s meta; a click on marked words opens the comment in the file's conversation (`open`).
 */
export function commentMarks(open: (id: string) => void): Plugin<DecorationSet> {
  let comments: readonly DocComment[] = [];
  let cache: CommentCache | null = null;
  return new Plugin<DecorationSet>({
    key: commentKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, old, before) {
        const meta = tr.getMeta(commentKey) as readonly DocComment[] | undefined;
        if (meta !== undefined) {
          comments = meta;
          if (!comments.length) {
            cache = null;
            return DecorationSet.empty;
          }
          cache = buildCommentCache(tr.doc, comments);
          return cache.set;
        }
        if (!tr.docChanged) return old;
        if (!comments.length) {
          cache = null;
          return DecorationSet.empty;
        }
        const inline = inlineEditInfo(tr);
        if (
          inline &&
          cache &&
          !cache.hasDuplicateIds &&
          cache.doc === before.doc &&
          cache.set === old &&
          cache.comments === comments
        ) {
          if (!inline.textChanged) {
            cache = { ...cache, doc: tr.doc };
            return old;
          }
          cache = updateCommentsInline(tr, cache, inline.dirty);
          return cache.set;
        }
        // Edits move the marks; words someone rewrote lose theirs once they no longer read the same.
        cache = buildCommentCache(tr.doc, comments);
        return cache.set;
      },
    },
    props: {
      decorations: (state) => commentKey.getState(state),
      handleClick(view, pos) {
        // A click that only puts the caret in marked words opens their comment; the caret still goes there.
        const hit = commentKey
          .getState(view.state)
          ?.find(pos, pos)
          .find((d) => typeof d.spec.comment === "string");
        if (hit) open(hit.spec.comment as string);
        return false;
      },
    },
  });
}

/** The top-level block with `id`, and where it starts. */
export function findBlock(state: EditorState, id: string): { node: PMNode; pos: number } | null {
  let found: { node: PMNode; pos: number } | null = null;
  state.doc.forEach((node, offset) => {
    if (!found && node.attrs.id === id) found = { node, pos: offset };
  });
  return found;
}

/** Where `text` first appears in a node's words (from `start`, the node's own position), or null. */
export function findText(node: PMNode, start: number, text: string): { from: number; to: number } | null {
  const want = text.trim();
  if (!want) return null;
  /** In one textblock whose words start at `base`: offsets of its words are positions (a line break is one, "\n"). */
  const within = (block: PMNode, base: number) => {
    const at = block.textBetween(0, block.content.size, "\n", "\n").indexOf(want);
    return at >= 0 ? { from: base + at, to: base + at + want.length } : null;
  };
  if (node.isTextblock) return within(node, start + 1);
  let hit: { from: number; to: number } | null = null;
  node.descendants((child, pos) => {
    if (hit) return false;
    if (!child.isTextblock) return true;
    hit = within(child, start + 1 + pos + 1);
    return false;
  });
  return hit;
}
