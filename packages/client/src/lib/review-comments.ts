import { addToGroup } from "@dougbot/ui/groups";
import { useCallback, useMemo, useState } from "react";
import type { VideoReviewNote } from "../video-reviews/types";
import type { ReviewWords } from "../video-reviews/words";
import { partitionPoint } from "./row-lookup";

type TimedNote = VideoReviewNote & { atMs: number };

/** A previous round can still be in the list. Only the displayed cut's points and stretches belong to its player. */
export function timedComments(notes: readonly VideoReviewNote[], version: number) {
  return notes.filter((n): n is TimedNote => n.version === version && n.atMs !== null).sort((a, b) => a.atMs - b.atMs);
}

// IDs are unique within each immutable cut. A single pick only scans its tie.
// For more picks on that cut, grow a prefix index only as far as requested.
const ranks = new WeakMap<readonly TimedNote[], { id: string; hit: number; prefix?: Map<string, number> }>();
function rank(notes: readonly TimedNote[], first: number, at: number, id: string) {
  const prior = ranks.get(notes);
  if (!prior) {
    let hit = first;
    while (notes[hit]?.atMs === at && notes[hit]?.id !== id) hit++;
    if (notes[hit]?.atMs !== at) hit = -1;
    ranks.set(notes, { id, hit });
    return hit;
  }
  if (prior.id === id && notes[prior.hit]?.atMs === at) return prior.hit;
  prior.prefix ??= new Map();
  const prefix = prior.prefix;
  const known = prefix.get(id);
  if (known !== undefined) return known;
  for (let i = prefix.size; i < notes.length; i++) {
    const key = (notes[i] as TimedNote).id;
    prefix.set(key, i);
    if (key === id) return i;
  }
  return -1;
}

/** Keep simultaneous comments distinct. Between marks the two arrows go to the marks on either side. */
export function commentSteps(notes: readonly TimedNote[], ms: number, picked: string | null) {
  const at = Math.round(ms);
  const first = notes[0]?.atMs === at ? 0 : partitionPoint(notes, (n) => n.atMs >= at);
  let index = notes[first]?.atMs === at ? first : -1;
  if (index >= 0 && picked && notes[first + 1]?.atMs === at) {
    if (notes[first + 2]?.atMs !== at) {
      if (notes[first + 1]?.id === picked) index++;
    } else {
      const chosen = rank(notes, first, at, picked);
      if (notes[chosen]?.atMs === at) index = chosen;
    }
  }
  const next = index >= 0 ? index + 1 : first;
  return {
    current: notes[index],
    previous: notes[(index < 0 ? next : index) - 1],
    next: notes[next],
    index,
    count: notes.length,
  };
}

export function useCommentSteps(
  notes: readonly VideoReviewNote[],
  version: number,
  nowMs: number,
  jump: (ms: number) => void,
  w: ReviewWords,
) {
  const [picked, setPicked] = useState<string | null>(null);
  const timed = useMemo(() => timedComments(notes, version), [notes, version]);
  const steps = commentSteps(timed, nowMs, picked);
  const { current, count, index } = steps;
  return {
    ...steps,
    label: w.commentPlace(index + 1, count),
    text: current && (current.body || (current.kind ? w.kinds[current.kind] : w.attachments)),
    go: useCallback(
      (note: VideoReviewNote | undefined) => {
        if (!note || note.atMs === null) return;
        setPicked(note.id);
        jump(note.atMs);
      },
      [jump],
    ),
  };
}

type Display = "web" | "rings";

/** Index source-order blocks so a seek can skip unrelated notes without sorting them.
 * Keep the current list while the clock stays between its nearest boundaries. */
export function markWindows(notes: readonly VideoReviewNote[], display: Display) {
  // Only point highlights have open ends. Time ranges and phone rings include both bounds.
  const rings = display === "rings";
  type Window = { note: VideoReviewNote; start: number; end: number; point: boolean };
  const blocks: { lo: number; hi: number; lastStart: number; firstEnd: number; items: Window[] }[] = [];
  let block: (typeof blocks)[number] | undefined;
  for (const note of notes) {
    const { atMs, endMs } = note;
    if (atMs === null || (rings && (note.x === null || note.y === null))) continue;
    const point = !rings && endMs === null;
    const start = atMs - (rings ? 450 : point ? 700 : 0);
    const end = (endMs ?? atMs) + (rings ? 900 : point ? 700 : 0);
    if (!block || block.items.length === 64) {
      block = { lo: start, hi: end, lastStart: start, firstEnd: end, items: [] };
      blocks.push(block);
    }
    block.lo = Math.min(block.lo, start);
    block.hi = Math.max(block.hi, end);
    block.lastStart = Math.max(block.lastStart, start);
    block.firstEnd = Math.min(block.firstEnd, end);
    block.items.push({ note, start, end, point });
  }
  // Scattered timestamps can defeat block skipping. Only pay for a time index
  // after repeated broad scans. At most three references per input on average.
  let scans = 0;
  let bins: Map<number, Window[]> | undefined;
  // Power-of-two milliseconds keep bucket boundaries exact.
  const size = 4096;
  function index() {
    const map = new Map<number, Window[]>();
    let budget = 3 * notes.length;
    for (const group of blocks)
      for (const item of group.items) {
        const first = Math.floor(item.start / size),
          last = Math.floor(item.end / size);
        budget -= last - first + 1;
        if (budget < 0 || last < first || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return;
        for (let key = first; key <= last; key++) addToGroup(map, key, item);
      }
    bins = map;
    blocks.length = 0;
  }
  let previous = Number.NaN,
    lo = 0,
    hi = 0;
  let shown: VideoReviewNote[] = [];
  function collect(ms: number) {
    let left = -Infinity,
      right = Infinity;
    const visible: VideoReviewNote[] = [];
    function scan(items: Window[]) {
      for (const { start, end, note, point } of items) {
        if (ms < start || (point && ms === start)) right = Math.min(right, start);
        else if (ms > end || (point && ms === end)) left = Math.max(left, end);
        else {
          visible.push(note);
          left = Math.max(left, start);
          right = Math.min(right, end);
        }
      }
    }
    if (bins) {
      const key = Math.floor(ms / size);
      left = key * size;
      right = left + size;
      const items = bins.get(key);
      if (items) scan(items);
    } else {
      let scanned = 0;
      for (const group of blocks) {
        if (ms < group.lo) right = Math.min(right, group.lo);
        else if (ms > group.hi) left = Math.max(left, group.hi);
        else if (ms > group.lastStart && ms < group.firstEnd) {
          for (const item of group.items) visible.push(item.note);
          left = Math.max(left, group.lastStart);
          right = Math.min(right, group.firstEnd);
        } else {
          scanned++;
          scan(group.items);
        }
      }
      if (scanned >= 4 && scanned * 2 >= blocks.length) {
        scans++;
        if (scans === 16) index();
      }
    }
    previous = ms;
    lo = left;
    hi = right;
    // Crossing a bucket boundary need not change the highlights.
    if (!bins || visible.length !== shown.length || visible.some((note, i) => note !== shown[i])) shown = visible;
  }
  return (ms: number) => {
    if (!Number.isFinite(ms)) return [];
    if (ms !== previous && !(ms > lo && ms < hi)) collect(ms);
    return shown;
  };
}

export function useVisibleMarks(notes: readonly VideoReviewNote[], ms: number, display: Display) {
  return useMemo(() => markWindows(notes, display), [notes, display])(ms);
}
