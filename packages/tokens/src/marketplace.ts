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

interface MarketplaceItemView {
  id: string;
  slug: string;
  name: string;
  summary: string;
  description: string;
  category: string;
  tags: string[];
  authorName: string;
  source: "builtin" | "listing" | "feed";
  visibility: "curated" | "org" | "public";
  version: number;
  installed: boolean;
  installedVersion: number | null;
  updateAvailable: boolean;
  canPublishVersion: boolean;
  /** This workspace's own listing's submission to the Marketplace feed (docs/adr/doug-0151-marketplace-feed.md). */
  feed?: MarketplaceFeedSubmission | null;
  /** This workspace's own listing's public link id, when it has one (doug-0114 addendum 2026-12-10). */
  shareId?: string | null;
  installCount: number;
  canDelete: boolean;
  createdAt: string | null;
}

export interface MarketplaceBotView extends MarketplaceItemView {
  handle: string;
  role: string;
  appearance: MarketplaceAppearance | null;
  instructions: string;
  knowledge: MarketplaceKnowledgeItem[];
  skills: MarketplaceBundledSkill[];
  installedAgentId: string | null;
  sourceAgentId?: string | null;
}

export interface MarketplaceSkillView extends MarketplaceItemView {
  body: string;
  installedSkillId: string | null;
  sourceSkillId?: string | null;
  assignedAgentIds: string[];
  usedByBots: MarketplaceBotReference[];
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

export interface MarketplaceOriginView<SyncTime extends string | null = string | null> {
  itemKey: string;
  listingId: string | null;
  source: "builtin" | "listing" | "feed";
  sourceName: string;
  authorName: string;
  visibility: "curated" | "org" | "public";
  installedVersion: number;
  latestVersion: number | null;
  status: MarketplaceSyncStatus;
  customizedParts: string[];
  pendingUpdateParts: string[];
  conflictingParts: string[];
  autoUpdate: boolean;
  installedAt: string;
  syncedAt: SyncTime;
  lastSync: {
    at: string;
    fromVersion: number;
    toVersion: number;
    updatedParts: string[];
    keptCustomParts: string[];
    addedSkills?: string[];
    preservedDisabledSkills?: string[];
  } | null;
}

/** A whole team for one project, installed in one click (doug-0114, addendum 2026-12-07). */
export interface MarketplaceOperationView<Rule> {
  guide?: MarketplaceOperationGuide;
  installedLeadId?: string;
  id: string;
  slug: string;
  name: string;
  summary: string;
  description: string;
  category: string;
  tags: string[];
  authorName: string;
  /** Connector presets the team works best with, in order. */
  connectors: string[];
  members: MarketplaceOperationMember<Rule>[];
}

export interface MarketplaceOperationMember<Rule> {
  key: string;
  title: string;
  lead: boolean;
  role: string;
  summary: string;
  appearance: MarketplaceAppearance | null;
  skills: { slug: string; name: string }[];
  /** `rule`: the cron as a rule, said by `ruleSentence`; null where none says it. */
  routines: { name: string; cron: string; rule: Rule | null }[];
}

export interface InstallMarketplaceOperationResult {
  project: string;
  agents: { id: string; name: string; handle: string; key: string; lead: boolean }[];
  routineIds: string[];
  /** Left paused though asked to start: the workspace's routine cap. */
  pausedRoutines: number;
  folderId: string | null;
  connectors: string[];
}

/** A shared bot or skill, as its public page shows it. */
export interface SharedMarketplaceItem {
  shareId: string;
  kind: "bot" | "skill";
  name: string;
  summary: string;
  description: string;
  category: string;
  tags: string[];
  authorName: string;
  version: number;
  installCount: number;
  updatedAt: string;
  bot: {
    handle: string;
    role: string;
    instructions: string;
    appearance: MarketplaceAppearance | null;
    skills: { slug: string; name: string; description: string }[];
    knowledgeCount: number;
  } | null;
  skill: { slug: string; description: string; body: string } | null;
  /** Only the start of its texts: read without signing in. */
  preview: boolean;
}

/** One item of the public Marketplace's grid (doug-0114 addendum 2026-12-10): read without a session. */
export interface PublicMarketplaceCard {
  id: string;
  kind: "bot" | "skill";
  name: string;
  summary: string;
  category: string;
  tags: string[];
  authorName: string;
  installCount: number;
  bot: { handle: string; role: string; appearance: MarketplaceAppearance | null } | null;
}

/**
 * One public Marketplace item's page: a link's page with the Marketplace's id in place of the link. `shareId`: a
 * listing's public link, the address another server opens it by; null for an item every server has.
 */
export type PublicMarketplaceItem = Omit<SharedMarketplaceItem, "shareId"> & { id: string; shareId: string | null };
