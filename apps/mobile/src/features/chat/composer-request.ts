import { channelHandoff } from "../shared/handoff";

/**
 * Text another screen hands to a conversation's composer: "Falar com o Theo" in two agents' conversation goes
 * back to the conversation that asked with "@theo " in its field; empty text only focuses the field (an agent tapped in
 * "New" opens your conversation ready to type). One at a time; the conversation's screen in view takes it once
 * (`takeComposerRequest`), so the one the person went back to gets it.
 */
export interface ComposerRequest {
  channelId: string;
  threadId?: string;
  text: string;
  /** When it was asked: tells two requests with the same text apart. */
  at: number;
  /** After what the field already holds, instead of in its place: a hand-off never erases a draft someone was writing. */
  join?: boolean;
}

const request = channelHandoff<Omit<ComposerRequest, "at">>();
export const takeComposerRequest = request.take;
export const currentComposerRequest = request.current;

export function requestComposerText(
  channelId: string,
  text: string,
  options: { join?: boolean; threadId?: string } = {},
) {
  request.put({ channelId, text, ...options });
}

export const composerRequestFor = (pending: ComposerRequest | null, channelId: string, threadId?: string | null) =>
  pending?.channelId === channelId && (pending.threadId === undefined || pending.threadId === threadId)
    ? pending
    : null;

export const useComposerRequest = (channelId: string, threadId?: string | null) =>
  composerRequestFor(request.usePending(channelId), channelId, threadId);
