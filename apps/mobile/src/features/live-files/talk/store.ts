import type { LiveRef, LiveSelection } from "@dougbot/client";
import { keyedValue } from "../../shared/keyed-value";

/** ADR 0199: file quotes belong only to the selected conversation root, including after switching workspaces. */
export const talkKey = (orgId: string, me: string | null, channelId: string, rootId: string | null) =>
  JSON.stringify([orgId, me, channelId, rootId]);
export const talkQuotes = keyedValue<LiveRef>();

/** One reveal per file. A later tap must survive an older screen's effect. */
const reveals = keyedValue<{ selection: LiveSelection; messageId?: string }>();
export const useRevealFor = reveals.useValue;
export const takeReveal = reveals.take;
export function revealOnOpen(fileId: string, selection: LiveSelection, messageId?: string) {
  reveals.set(fileId, messageId ? { selection, messageId } : { selection });
}

/** Called on dispatch, after the attachment checks and upload. Never take a replacement quote. */
export function takeLiveQuote(key: string, shown: LiveRef | null, meta?: Record<string, unknown>) {
  return shown && talkQuotes.take(key, shown) ? { ...meta, liveRef: shown } : meta;
}
