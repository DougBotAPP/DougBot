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

/**
 * The take being recorded now, and how to send it (docs/adr/doug-0155-iphone-action-button-dictation.md): a second
 * press of the button that started it sends it, the conversation's own send. One at a time: the microphone is one.
 */
let recording: { channelId: string; agentId: string | null; send: () => Promise<boolean> | false } | null = null;

/** Marks a take as recording; the returned function unmarks it (only if it is still the one). */
export function holdDictation(
  channelId: string,
  agentId: string | null,
  send: () => Promise<boolean> | false,
): () => void {
  const mine = { channelId, agentId, send };
  recording = mine;
  return () => {
    if (recording === mine) recording = null;
  };
}

/** The take recording now, if any. */
export function dictatingNow(): { channelId: string; agentId: string | null } | null {
  return recording ? { channelId: recording.channelId, agentId: recording.agentId } : null;
}

/**
 * Sends the take recording now. False at once when there was none or it couldn't end yet (still starting); else
 * resolves once the take is queued, so whatever comes next (another conversation) never cuts it short.
 */
export function sendDictation(): Promise<boolean> | false {
  if (!recording) return false;
  const { send } = recording;
  try {
    return send();
  } catch {
    return false;
  }
}
