/**
 * A conversation asked to open already recording (docs/adr/doug-0126-talk-from-the-button.md): its microphone takes the
 * request once, as a tap on it would.
 */
let wanted: { channelId: string; at: number } | null = null;
const listeners = new Set<() => void>();
/** A conversation that doesn't open within this is not the one the person pressed for. */
export const DICTATION_WAIT_MS = 15_000;

export function requestDictation(channelId: string, now = Date.now()): void {
  wanted = { channelId, at: now };
  for (const fn of listeners) fn();
}

/** Whether this conversation was asked to record, forgetting it. */
export function takeDictation(channelId: string, now = Date.now()): boolean {
  if (!wanted) return false;
  if (now - wanted.at > DICTATION_WAIT_MS) {
    wanted = null;
    return false;
  }
  if (wanted.channelId !== channelId) return false;
  wanted = null;
  return true;
}

export function onDictationRequest(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
