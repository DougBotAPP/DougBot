import {
  type DocBlock,
  type DocumentSource,
  documentBody,
  documentSource,
  readBlockNode,
} from "@dougbot/live/document";
import * as Y from "yjs";

/**
 * A document as plain blocks for drawing, read again only where it changed (ADR 0200): an untouched block keeps its
 * exact `DocBlock` object reference, so `memo(BlockView)` skips untouched blocks while someone types or an agent edits
 * elsewhere in a long document. Mirrors `DeckReader` on the web (`slides/deck.ts`).
 */
export interface DocumentSnapshot {
  blocks: readonly DocBlock[];
  source: DocumentSource | null;
}

type TopNode = Y.XmlElement | Y.XmlText;

const isTopNode = (value: unknown): value is TopNode => value instanceof Y.XmlElement || value instanceof Y.XmlText;

export class IncrementalDocReader {
  private readonly body: Y.XmlFragment;
  private readonly meta: Y.Map<unknown>;
  private readonly cache = new Map<TopNode, DocBlock | null>();
  private readonly nodeToBlockIdx = new Map<TopNode, number>();
  private readonly dirty = new Set<TopNode>();
  private lastBlocks: DocBlock[] = [];
  private lastSource: DocumentSource | null = null;
  private last: DocumentSnapshot | null = null;
  private structureChanged = true;
  private metaChanged = true;
  private changed = true;
  private attached = false;

  constructor(private readonly doc: Y.Doc) {
    this.body = documentBody(doc);
    this.meta = doc.getMap<unknown>("meta");
  }

  attach() {
    if (this.attached) return;
    this.attached = true;
    this.cache.clear();
    this.nodeToBlockIdx.clear();
    this.dirty.clear();
    this.structureChanged = true;
    this.metaChanged = true;
    this.changed = true;
    this.body.observeDeep(this.onBodyChange);
    this.meta.observe(this.onMetaChange);
  }

  detach() {
    if (!this.attached) return;
    this.attached = false;
    this.body.unobserveDeep(this.onBodyChange);
    this.meta.unobserve(this.onMetaChange);
  }

  private readonly onBodyChange = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
    for (const event of events) {
      if (event.target === this.body) {
        this.structureChanged = true;
        continue;
      }
      let node: Y.AbstractType<unknown> | null = event.target;
      while (node && node.parent !== this.body) {
        node = node.parent as Y.AbstractType<unknown> | null;
      }
      if (node && isTopNode(node)) this.dirty.add(node);
      else this.structureChanged = true;
    }
    this.changed = true;
  };

  private readonly onMetaChange = () => {
    this.metaChanged = true;
    this.changed = true;
  };

  /** Full body scan reusing cached `DocBlock` objects for every untouched top-level Yjs node. */
  private readFromBody(): DocBlock[] {
    const out: DocBlock[] = [];
    const seen = new Set<TopNode>();
    this.nodeToBlockIdx.clear();
    for (const raw of this.body.toArray()) {
      if (!isTopNode(raw)) continue;
      seen.add(raw);
      let block: DocBlock | null;
      if (!this.dirty.has(raw) && this.cache.has(raw)) {
        block = this.cache.get(raw) ?? null;
      } else {
        block = readBlockNode(raw, true);
        this.cache.set(raw, block);
      }
      if (block) {
        this.nodeToBlockIdx.set(raw, out.length);
        out.push(block);
      }
    }
    for (const node of [...this.cache.keys()]) {
      if (!seen.has(node)) this.cache.delete(node);
    }
    this.dirty.clear();
    this.structureChanged = false;
    return out;
  }

  /** The document now: unchanged blocks keep the exact same objects as last time. `_at`: the room's version asked for. */
  read(_at?: number): DocumentSnapshot {
    if (this.attached && !this.changed && this.last) return this.last;
    if (!this.attached) {
      this.cache.clear();
      this.nodeToBlockIdx.clear();
      this.dirty.clear();
      this.structureChanged = true;
      this.metaChanged = true;
    }
    let blocks: DocBlock[];
    if (this.attached && !this.structureChanged && this.last) {
      if (this.dirty.size === 0) {
        blocks = this.lastBlocks;
      } else {
        let canPatch = true;
        const next = this.lastBlocks.slice();
        for (const node of this.dirty) {
          const prevBlock = this.cache.get(node) ?? null;
          const nextBlock = readBlockNode(node, true);
          const idx = this.nodeToBlockIdx.get(node);
          if ((prevBlock !== null) !== (nextBlock !== null) || (nextBlock !== null && idx === undefined)) {
            this.cache.set(node, nextBlock);
            this.dirty.delete(node);
            canPatch = false;
            break;
          }
          this.cache.set(node, nextBlock);
          if (nextBlock !== null && idx !== undefined) next[idx] = nextBlock;
        }
        if (canPatch) {
          this.dirty.clear();
          blocks = next;
        } else {
          blocks = this.readFromBody();
        }
      }
    } else {
      blocks = this.readFromBody();
    }
    if (this.metaChanged || !this.last) {
      this.lastSource = documentSource(this.doc);
      this.metaChanged = false;
    }
    this.lastBlocks = blocks;
    this.last = { blocks, source: this.lastSource };
    this.changed = false;
    return this.last;
  }
}
