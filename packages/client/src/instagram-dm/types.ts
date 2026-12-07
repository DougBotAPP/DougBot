export interface InstagramDmAccount {
  id: string;
  instagramId: string;
  username: string;
  name: string | null;
  profilePictureUrl: string | null;
  followersCount: number | null;
  webhookSubscribed: boolean;
  webhookError: string | null;
  pausedUntil: string | null;
  pauseReason: string | null;
  campaignCount: number;
  activeCampaignCount: number;
}

export interface InstagramDmOverview {
  configured: boolean;
  manage: boolean;
  accounts: InstagramDmAccount[];
  summary: {
    campaigns: number;
    activeCampaigns: number;
    dmsSent: number;
    clicks: number;
    uniqueClicks: number;
    ctr: number;
  };
}

export interface InstagramMediaSummary {
  id: string;
  caption?: string;
  mediaType?: string;
  mediaProductType?: string;
  permalink?: string;
  thumbnailUrl?: string;
  mediaUrl?: string;
  timestamp?: string;
  commentsCount?: number;
  likeCount?: number;
}

export interface InstagramTrackedLink {
  id: string;
  slug: string;
  label: string | null;
  destinationUrl: string;
  position: number;
  clicks: number;
}

export interface InstagramCampaignStats {
  sent: number;
  failed: number;
  clicks: number;
  uniqueClicks: number;
  ctr: number;
}

export interface InstagramDmCampaign {
  id: string;
  orgId: string;
  accountId: string;
  accountUsername: string | null;
  name: string;
  postId: string | null;
  postUrl: string | null;
  postCaption: string | null;
  postThumbnailUrl: string | null;
  matchAnyPost: boolean;
  pendingNextReel: boolean;
  dmTriggerEnabled: boolean;
  keywords: string[];
  matchAnyWord: boolean;
  wholeWordMatch: boolean;
  dmMessage: string;
  linkButtonLabel: string | null;
  openingDmEnabled: boolean;
  openingDmMessage: string | null;
  openingDmButtonLabel: string | null;
  requireFollow: boolean;
  followPromptMessage: string | null;
  followPromptButtonLabel: string | null;
  followUpEnabled: boolean;
  followUpMessage: string | null;
  followUpDelayMinutes: number;
  publicReplyEnabled: boolean;
  publicReplyMessages: string[];
  isActive: boolean;
  trackedLinks: InstagramTrackedLink[];
  stats: InstagramCampaignStats;
  createdAt: string;
  updatedAt: string;
}

export interface InstagramCampaignLinkInput {
  id?: string;
  label?: string | null;
  destinationUrl: string;
}

export interface InstagramCampaignInput {
  accountId: string;
  name: string;
  postId?: string | null;
  postUrl?: string | null;
  postCaption?: string | null;
  postThumbnailUrl?: string | null;
  matchAnyPost?: boolean;
  pendingNextReel?: boolean;
  dmTriggerEnabled?: boolean;
  keywords?: string[];
  matchAnyWord?: boolean;
  wholeWordMatch?: boolean;
  dmMessage: string;
  linkButtonLabel?: string | null;
  openingDmEnabled?: boolean;
  openingDmMessage?: string | null;
  openingDmButtonLabel?: string | null;
  requireFollow?: boolean;
  followPromptMessage?: string | null;
  followPromptButtonLabel?: string | null;
  followUpEnabled?: boolean;
  followUpMessage?: string | null;
  followUpDelayMinutes?: number;
  publicReplyEnabled?: boolean;
  publicReplyMessages?: string[];
  isActive?: boolean;
  links?: InstagramCampaignLinkInput[];
}

export type InstagramCampaignPatch = Partial<Omit<InstagramCampaignInput, "accountId">>;

export interface InstagramDmLog {
  id: string;
  campaignId: string;
  campaignName: string;
  accountId: string;
  triggerKind: string;
  externalId: string;
  recipientId: string;
  recipientUsername: string | null;
  triggerText: string;
  matchedKeyword: string | null;
  status: string;
  attempts: number;
  dmSentAt: string | null;
  dmDeliveryUnconfirmed: boolean;
  errorMessage: string | null;
  publicReplySentAt: string | null;
  publicReplyDeliveryUnconfirmed: boolean;
  publicReplyError: string | null;
  createdAt: string;
}

export interface InstagramDmLogPage {
  logs: InstagramDmLog[];
  next: string | null;
}

export interface InstagramDmLogsFilter {
  campaignId?: string;
  accountId?: string;
  status?: string;
  limit?: number;
}
