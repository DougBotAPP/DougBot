import { channelHandoff } from "../shared/handoff";
import type { SharedFile } from "./inbox";

/**
 * What the share sheet hands to the conversation it opens: the files and the words, sent there at once through the
 * conversation's own sending (uploads, the message, the agent's "pensando…"), so a shared photo goes exactly as one
 * picked in the chat. One at a time; the conversation it is for takes it once.
 */
export interface ShareHandoff {
  channelId: string;
  files: SharedFile[];
  text: string;
  at: number;
}

const shared = channelHandoff<Omit<ShareHandoff, "at">>();
export const handShare = shared.put;
export const takeShareHandoff = shared.take;
export const useShareHandoff = shared.usePending;
