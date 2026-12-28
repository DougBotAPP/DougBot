/**
 * How the copies of one agent across workspaces keep one text of instructions (ADR doug-0013 §3): line by line, in code,
 * never by a model. Nothing a person or the agent wrote in one copy is lost in another: when two copies changed the
 * same text, the newer one is the base and the other's own changes are applied to it.
 */
import { wordSet, wordSetSimilarity } from "./context/items";

export interface TextVersion {
  text: string;
  /** When that copy last changed (ms): the newer wins where two say the same thing differently. */
  at: number;
}

/** A line this close to one already there is the same rule reworded: on a first join the newer wording stays alone. */
export const REWORDED = 0.5;

const keyOf = (line: string) => line.trim();

/**
 * Puts `line` (the `index`th of `from`) into `out` right after the nearest line before it in `from` that `out` also
 * has, so a rule lands in its section; with none, where it was (the top) or at the end.
 */
export function insertAnchored(out: string[], from: string[], index: number, line: string) {
  for (let i = index - 1; i >= 0; i--) {
    const anchor = keyOf(from[i] ?? "");
    if (!anchor) continue;
    const at = lastIndexOf(out, anchor);
    if (at >= 0) {
      out.splice(at + 1, 0, line);
      return;
    }
  }
  if (index === 0) out.unshift(line);
  else out.push(line);
}

function lastIndexOf(lines: string[], key: string) {
  for (let i = lines.length - 1; i >= 0; i--) if (keyOf(lines[i] ?? "") === key) return i;
  return -1;
}

const newestFirst = (versions: TextVersion[]) => [...versions].sort((a, b) => b.at - a.at);

interface LineNode {
  text: string;
  key: string;
  prev: LineNode | null;
  next: LineNode | null;
}

/**
 * The first time copies are joined (nothing in common is known yet): the newest text, plus every line of the others
 * that says something it doesn't. A line close to one it has is the same rule in an older wording and stays out.
 */
export function joinInstructions(versions: TextVersion[]): string {
  const [newest, ...rest] = newestFirst(versions);
  if (!newest) return "";
  let head: LineNode | null = null;
  let tail: LineNode | null = null;
  const lastNodeByKey = new Map<string, LineNode>();
  const outSets: Set<string>[] = [];
  const byWord = new Map<string, number[]>();
  let hasEmptyWordSetLine = false;

  const indexWords = (ws: Set<string>) => {
    const id = outSets.length;
    outSets.push(ws);
    if (ws.size === 0) hasEmptyWordSetLine = true;
    for (const w of ws) {
      let bucket = byWord.get(w);
      if (!bucket) {
        bucket = [];
        byWord.set(w, bucket);
      }
      bucket.push(id);
    }
  };

  for (const line of newest.text.split("\n")) {
    const key = keyOf(line);
    const node: LineNode = { text: line, key, prev: tail, next: null };
    if (tail) tail.next = node;
    else head = node;
    tail = node;
    if (key) {
      lastNodeByKey.set(key, node);
      indexWords(wordSet(line));
    }
  }

  let seenStamp = new Int32Array(Math.max(64, outSets.length * 2));
  let stamp = 0;

  const hasSimilar = (line: string): { hit: boolean; ws: Set<string> } => {
    const ws = wordSet(line);
    const size = ws.size;
    if (size === 0) return { hit: hasEmptyWordSetLine, ws };
    const minSize = Math.ceil(size * REWORDED);
    const maxSize = Math.floor(size / REWORDED);
    // By pigeonhole principle, any set with Jaccard >= REWORDED shares at least `minInter` words,
    // so it must appear in the `prefixLen` rarest words' posting lists.
    const minInter = Math.max(1, Math.ceil(((minSize + size) * REWORDED) / (1 + REWORDED) - 1e-12));
    const lists: number[][] = [];
    for (const w of ws) {
      const bucket = byWord.get(w);
      if (bucket) lists.push(bucket);
    }
    if (lists.length < minInter) return { hit: false, ws };
    // Sort by ascending list length so high-frequency stopwords fall outside the prefix.
    const take = lists.length - minInter + 1;
    if (take < lists.length) lists.sort((a, b) => a.length - b.length);
    if (seenStamp.length < outSets.length) seenStamp = new Int32Array(outSets.length * 2);
    const cur = ++stamp;
    for (let p = 0; p < take; p++) {
      const cand = lists[p];
      if (!cand) continue;
      for (let j = 0; j < cand.length; j++) {
        const id = cand[j] ?? 0;
        if (seenStamp[id] === cur) continue;
        seenStamp[id] = cur;
        const other = outSets[id];
        if (!other || other.size < minSize || other.size > maxSize) continue;
        if (wordSetSimilarity(other, ws) >= REWORDED) return { hit: true, ws };
      }
    }
    return { hit: false, ws };
  };

  const insertAfter = (anchor: LineNode | null, line: string, key: string, atStart: boolean): LineNode => {
    const node: LineNode = { text: line, key, prev: null, next: null };
    if (anchor) {
      node.prev = anchor;
      node.next = anchor.next;
      if (anchor.next) anchor.next.prev = node;
      else tail = node;
      anchor.next = node;
    } else if (atStart) {
      node.next = head;
      if (head) head.prev = node;
      else tail = node;
      head = node;
    } else {
      node.prev = tail;
      if (tail) tail.next = node;
      else head = node;
      tail = node;
    }
    lastNodeByKey.set(key, node);
    return node;
  };

  for (const v of rest) {
    const lines = v.text.split("\n");
    let nearestAnchor: LineNode | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const key = keyOf(line);
      if (!key) continue;
      const existing = lastNodeByKey.get(key);
      if (existing) {
        nearestAnchor = existing;
        continue;
      }
      const { hit, ws } = hasSimilar(line);
      if (hit) continue;
      nearestAnchor = insertAfter(nearestAnchor, line, key, i === 0);
      indexWords(ws);
    }
  }

  const out: string[] = [];
  for (let cur = head; cur; cur = cur.next) out.push(cur.text);
  return out.join("\n");
}

/**
 * Copies that held `base` at the last sync, some changed since: one change is everyone's; several are applied
 * together (the newest as it is, each other one's added and removed lines on top of it). Two copies that changed the
 * same line keep both wordings rather than lose one.
 */
export function mergeInstructions(base: string, versions: TextVersion[]): string {
  const changed = versions.filter((v) => v.text !== base);
  if (changed.length === 0) return base;
  const distinct = [...new Set(changed.map((v) => v.text))];
  if (distinct.length === 1) return distinct[0] as string;
  const [newest, ...rest] = newestFirst(changed);
  if (!newest) return base;
  const baseKeys = base.split("\n").map(keyOf);
  const inBase = new Set(baseKeys);
  let head: LineNode | null = null;
  let tail: LineNode | null = null;
  const nodesByKey = new Map<string, LineNode[]>();
  const addNodeIndex = (node: LineNode) => {
    if (!node.key) return;
    let bucket = nodesByKey.get(node.key);
    if (!bucket) {
      bucket = [];
      nodesByKey.set(node.key, bucket);
    }
    bucket.push(node);
  };
  const unlink = (node: LineNode) => {
    if (node.prev) node.prev.next = node.next;
    else head = node.next;
    if (node.next) node.next.prev = node.prev;
    else tail = node.prev;
  };
  for (const line of newest.text.split("\n")) {
    const node: LineNode = { text: line, key: keyOf(line), prev: tail, next: null };
    if (tail) tail.next = node;
    else head = node;
    tail = node;
    addNodeIndex(node);
  }
  for (const v of rest) {
    const lines = v.text.split("\n");
    const own = new Set(lines.map(keyOf));
    for (const key of baseKeys) {
      if (!key || own.has(key)) continue;
      const bucket = nodesByKey.get(key);
      if (bucket && bucket.length > 0) {
        const first = bucket.shift();
        if (first) unlink(first);
      }
    }
    let nearestAnchor: LineNode | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const key = keyOf(line);
      if (!key) continue;
      const bucket = nodesByKey.get(key);
      const liveExisting = bucket && bucket.length > 0 ? (bucket[bucket.length - 1] ?? null) : null;
      if (liveExisting) {
        nearestAnchor = liveExisting;
        continue;
      }
      if (inBase.has(key)) continue;
      const node: LineNode = { text: line, key, prev: null, next: null };
      if (nearestAnchor) {
        node.prev = nearestAnchor;
        node.next = nearestAnchor.next;
        if (nearestAnchor.next) nearestAnchor.next.prev = node;
        else tail = node;
        nearestAnchor.next = node;
      } else if (i === 0) {
        node.next = head;
        if (head) head.prev = node;
        else tail = node;
        head = node;
      } else {
        node.prev = tail;
        if (tail) tail.next = node;
        else head = node;
        tail = node;
      }
      addNodeIndex(node);
      nearestAnchor = node;
    }
  }
  const out: string[] = [];
  for (let cur = head; cur; cur = cur.next) out.push(cur.text);
  return out.join("\n");
}
