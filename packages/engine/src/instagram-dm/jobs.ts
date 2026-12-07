/**
 * Outbox job kind names and payload types shared cleanly between incoming webhooks, workers and job handlers without
 * introducing circular dependencies with native Meta connectors.
 */

export const INSTAGRAM_DM_COMMENT_JOB = "instagram_dm.comment";
export const INSTAGRAM_DM_MESSAGE_JOB = "instagram_dm.message";
export const INSTAGRAM_DM_POSTBACK_JOB = "instagram_dm.postback";
export const INSTAGRAM_DM_FOLLOWUP_JOB = "instagram_dm.follow_up";

export interface InstagramCommentJobPayload {
  accountId: string;
  instagramId: string;
  commentId: string;
  commentText: string;
  commenterId: string;
  commenterName: string | null;
  mediaId: string;
  originalMediaId: string | null;
  source: "webhook" | "polling";
  requeueAttempt?: number;
  slotAt?: number;
}

export interface InstagramMessageJobPayload {
  accountId: string;
  instagramId: string;
  messageId: string;
  messageText: string;
  senderId: string;
}

export interface InstagramPostbackJobPayload {
  accountId: string;
  instagramId: string;
  userId: string;
  payload: string;
  mid?: string | null;
  fallback?: boolean;
  recheckAttempt?: number;
}

export interface InstagramFollowUpJobPayload {
  accountId: string;
  instagramId: string;
  campaignId: string;
  userId: string;
  recipientUsername?: string | null;
}

export const DEFAULT_READ_FALLBACK_DELAY_MS = 5 * 60_000;
