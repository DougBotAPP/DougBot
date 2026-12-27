/**
 * Types for the Marketplace of Bots and Skills (docs/adr/doug-0114-marketplace-bots-skills.md).
 */

export const MARKETPLACE_CATEGORIES = [
  "marketing",
  "sales",
  "support",
  "engineering",
  "operations",
  "finance",
  "design",
  "hr",
  "legal",
  "data",
  "productivity",
] as const;

export type MarketplaceCategory = (typeof MARKETPLACE_CATEGORIES)[number];

export interface MarketplaceAppearance {
  color: string;
  eyes: string;
  accessory: string;
  shape?: string;
}

export interface MarketplaceOperationGuide<T = string> {
  indicators: T[];
  examples: T[];
  checklist: T[];
}

export interface MarketplaceKnowledgeItem {
  kind: "rule" | "lesson" | "fact" | "preference" | "note";
  title: string;
  content: string;
  pinned?: boolean;
}

export interface MarketplaceBundledSkill {
  slug: string;
  name: string;
  description: string;
  body: string;
  metadata?: Record<string, unknown>;
}

export interface MarketplaceBotReference {
  id: string;
  name: string;
  handle: string;
}

export type MarketplaceSyncStatus = "up_to_date" | "update_available" | "source_removed";

export interface MarketplaceBotView {
  id: string;
  slug: string;
  name: string;
  handle: string;
  role: string;
  summary: string;
  description: string;
  category: string;
  tags: string[];
  appearance: MarketplaceAppearance | null;
  instructions: string;
  knowledge: MarketplaceKnowledgeItem[];
  skills: MarketplaceBundledSkill[];
  authorName: string;
  source: "builtin" | "listing" | "feed";
  visibility: "curated" | "org" | "public";
  version: number;
  installed: boolean;
  installedAgentId: string | null;
  installedVersion: number | null;
  updateAvailable: boolean;
  canPublishVersion: boolean;
  sourceAgentId?: string | null;
  /** This workspace's own listing's submission to the Marketplace feed (docs/adr/doug-0151-marketplace-feed.md). */
  feed?: MarketplaceFeedSubmission | null;
  /** This workspace's own listing's public link id, when it has one (doug-0114 addendum 2026-12-10). */
  shareId?: string | null;
  installCount: number;
  canDelete: boolean;
  createdAt: string | null;
}

export interface MarketplaceSkillView {
  id: string;
  slug: string;
  name: string;
  summary: string;
  description: string;
  body: string;
  category: string;
  tags: string[];
  authorName: string;
  source: "builtin" | "listing" | "feed";
  visibility: "curated" | "org" | "public";
  version: number;
  installed: boolean;
  installedSkillId: string | null;
  installedVersion: number | null;
  updateAvailable: boolean;
  canPublishVersion: boolean;
  sourceSkillId?: string | null;
  feed?: MarketplaceFeedSubmission | null;
  /** This workspace's own listing's public link id, when it has one (doug-0114 addendum 2026-12-10). */
  shareId?: string | null;
  assignedAgentIds: string[];
  installCount: number;
  usedByBots: MarketplaceBotReference[];
  canDelete: boolean;
  createdAt: string | null;
}

/** Where a listing stands on its way to every DougBot server, through the feed's review. */
export interface MarketplaceFeedSubmission {
  state: "pending" | "approved" | "rejected" | "superseded";
  /** The listing's version that was sent. */
  version: number;
  /** What the reviewer said, when they did. */
  note: string | null;
  sentAt: string;
}

export interface MarketplaceEditableAgent {
  id: string;
  name: string;
  handle: string;
  role: string;
  appearance: MarketplaceAppearance | null;
  photo: string | null;
  isRightHand: boolean;
  enabledSkillIds: string[];
  enabledSkillSlugs: string[];
}

export interface MarketplacePermissions {
  /** This server reads the Marketplace feed: a listing can go to every server. */
  canSendToFeed?: boolean;
  canImportBots: boolean;
  canInstallTeamSkills: boolean;
  canPublish: boolean;
}

export interface MarketplaceListingSummary {
  id: string;
  itemId: string;
  kind: "bot" | "skill";
  slug: string;
  name: string;
  summary: string;
  description: string;
  category: string;
  tags: string[];
  visibility: "org" | "public";
  authorName: string;
  version: number;
  installCount: number;
  createdAt: string;
}

export interface MarketplaceBotPublishPreview {
  agentId: string;
  name: string;
  handle: string;
  role: string;
  instructions: string;
  knowledge: MarketplaceKnowledgeItem[];
  skills: MarketplaceBundledSkill[];
  skippedPrivateMemories: number;
  skippedSecretItems: number;
  skippedSkills: number;
}
