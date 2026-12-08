/**
 * When a conversation asks the server for its active runs (docs/adr/doug-0154-mobile-chat-fast-scroll.md). It asked on
 * opening and again when the channel's subscription was confirmed a moment later: two reads of the same thing on every
 * open. The one that counts is the second (a run that started in between is in it, and its events reach us from then
 * on), so with the socket open the first waits for it, and asks by itself only if no confirmation comes in time (the
 * channel was already subscribed by a screen under this one). Without an open socket it asks at once.
 */

/** How long the first read waits for the subscription's confirmation (ms). */
export const SUBSCRIBED_WAIT_MS = 1000;

export interface SubscribedSource {
  readonly isOpen: boolean;
  onSubscribed(listener: (channelId: string) => void): () => void;
}

/**
 * Asks with `check` once on opening (at the confirmation, or `wait` ms after) and at every later confirmation, where
 * `subscribed` runs too (what the lists missed before it). Returns the stop.
 */
export function watchActiveRuns(
  connection: SubscribedSource | null | undefined,
  channelId: string,
  check: () => void,
  subscribed: () => void,
  wait = SUBSCRIBED_WAIT_MS,
): () => void {
  let first: ReturnType<typeof setTimeout> | null = null;
  if (connection?.isOpen)
    first = setTimeout(() => {
      first = null;
      check();
    }, wait);
  else check();
  const off = connection?.onSubscribed((id) => {
    if (id !== channelId) return;
    if (first !== null) clearTimeout(first);
    first = null;
    check();
    subscribed();
  });
  return () => {
    if (first !== null) clearTimeout(first);
    off?.();
  };
}
