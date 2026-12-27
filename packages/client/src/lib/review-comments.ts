import { useMemo, useState } from "react";
import type { VideoReviewNote } from "../video-reviews/types";
import type { ReviewWords } from "../video-reviews/words";

type TimedNote = VideoReviewNote & { atMs: number };

/** A previous round can still be in the list. Only the displayed cut's points and stretches belong to its player. */
export function timedComments(notes: readonly VideoReviewNote[], version: number) {
  return notes.filter((n): n is TimedNote => n.version === version && n.atMs !== null).sort((a, b) => a.atMs - b.atMs);
}

/** Keep simultaneous comments distinct. Between marks the two arrows go to the marks on either side. */
export function commentSteps(notes: readonly TimedNote[], ms: number, picked: string | null) {
  const at = Math.round(ms);
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((notes[mid] as TimedNote).atMs < at) lo = mid + 1;
    else hi = mid;
  }
  const first = lo < notes.length && (notes[lo] as TimedNote).atMs >= at ? lo : -1;
  const here = first >= 0 && (notes[first] as TimedNote).atMs === at;
  let chosen = -1;
  if (here && picked) {
    for (let i = first; i < notes.length && (notes[i] as TimedNote).atMs === at; i++) {
      if ((notes[i] as TimedNote).id === picked) {
        chosen = i;
        break;
      }
    }
  }
  const index = here ? (chosen < 0 ? first : chosen) : -1;
  const next = index >= 0 ? index + 1 : first < 0 ? notes.length : first;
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
    go(note: VideoReviewNote | undefined) {
      if (!note || note.atMs === null) return;
      setPicked(note.id);
      jump(note.atMs);
    },
  };
}
