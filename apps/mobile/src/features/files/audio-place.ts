/**
 * Where each sound file stopped, its length and its speed, outside React: a row the list recycles comes back at the
 * same place, and the conversation's player and the file screen's are the same one. Pure: `audio.ts` plays.
 */
export interface AudioPlace {
  /** Where it is, 0 to 1. */
  at: number;
  /** Its length in seconds; 0 until known. */
  total: number;
  speed: number;
  ended: boolean;
}

const START: AudioPlace = { at: 0, total: 0, speed: 1, ended: false };
/** The clock shows seconds: a move smaller than this redraws nothing. */
const STEP_S = 0.25;
const places = new Map<string, AudioPlace>();
/** What the rows draw: `places` as of the last redraw. */
const drawn = new Map<string, AudioPlace>();
const listeners = new Set<() => void>();

export const subscribeAudio = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
/** What a row draws. */
export const drawnAudio = (id: string): AudioPlace => drawn.get(id) ?? START;
/** Where it is exactly, to go on from. */
export const audioPlace = (id: string): AudioPlace => places.get(id) ?? START;

export function moveAudio(id: string, change: Partial<AudioPlace>) {
  const next = { ...audioPlace(id), ...change };
  places.set(id, next);
  const now = drawn.get(id);
  const still =
    now &&
    now.total === next.total &&
    now.speed === next.speed &&
    now.ended === next.ended &&
    Math.abs(next.at - now.at) * next.total < STEP_S;
  if (still) return;
  drawn.set(id, next);
  for (const listener of listeners) listener();
}
