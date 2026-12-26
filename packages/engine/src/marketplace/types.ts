import type { schema } from "@dougbot/db";
import type {
  MarketplaceAppearance,
  MarketplaceBotView,
  MarketplaceCategory,
  MarketplaceEditableAgent,
  MarketplaceOperationGuide,
  MarketplacePermissions,
  MarketplaceSkillView,
  MarketplaceSyncStatus,
} from "@dougbot/tokens/marketplace";
import type { Agent } from "../agents";
import type { ScheduleRule } from "../rrule";
import type { SkillDetail } from "../skills";

export {
  MARKETPLACE_CATEGORIES,
  type MarketplaceAppearance,
  type MarketplaceBotPublishPreview,
  type MarketplaceBotReference,
  type MarketplaceBotView,
  type MarketplaceCategory,
  type MarketplaceEditableAgent,
  type MarketplaceFeedSubmission as MarketplaceFeedSubmissionView,
  type MarketplaceListingSummary,
  type MarketplacePermissions,
  type MarketplaceSkillView,
  type MarketplaceSyncStatus,
} from "@dougbot/tokens/marketplace";

export type MarketplaceKnowledgeItem = schema.MarketplaceKnowledgeItem;
export type MarketplaceBundledSkill = schema.MarketplaceBundledSkill;
export type MarketplaceBotPayload = schema.MarketplaceBotPayload;
export type MarketplaceSkillPayload = schema.MarketplaceSkillPayload;

export interface MarketplaceOriginView {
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
  syncedAt: string;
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

/** A whole team for one project (doug-0114, addendum 2026-12-07), installed with `installMarketplaceOperation`. */
export interface MarketplaceOperationView {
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
  /** Connector presets the team works best with. */
  connectors: string[];
  members: {
    key: string;
    title: string;
    lead: boolean;
    role: string;
    summary: string;
    appearance: MarketplaceAppearance | null;
    skills: { slug: string; name: string }[];
    /** `rule`: the cron as a schedule rule, for the apps' sentence; null where no rule says it. */
    routines: { name: string; cron: string; rule: ScheduleRule | null }[];
  }[];
}

export interface MarketplaceCatalogView {
  categories: MarketplaceCategory[];
  operations: MarketplaceOperationView[];
  bots: MarketplaceBotView[];
  skills: MarketplaceSkillView[];
  editableAgents: MarketplaceEditableAgent[];
  permissions: MarketplacePermissions;
}

export interface ImportMarketplaceBotInput {
  name?: string;
  handle?: string;
  includeSkills?: boolean;
  includeKnowledge?: boolean;
  autoUpdate?: boolean;
  locale?: string | null;
  /** The listing's public link, when the person adds it from there (doug-0114 addendum 2026-12-10). */
  shareId?: string;
}

export interface ImportMarketplaceBotResult {
  agent: Agent;
  skills: SkillDetail[];
  knowledgeCount: number;
  renamedHandle: boolean;
  installId: string;
}

export interface ImportMarketplaceSkillInput {
  agentIds?: string[];
  personal?: boolean;
  defaultForNewAgents?: boolean;
  overwrite?: boolean;
  autoUpdate?: boolean;
  locale?: string | null;
  /** The listing's public link, when the person adds it from there (doug-0114 addendum 2026-12-10). */
  shareId?: string;
}

export interface ImportMarketplaceSkillResult {
  skill: SkillDetail;
  assignedAgentIds: string[];
  alreadyAssignedAgentIds: string[];
  created: boolean;
  installId: string;
}

export interface PublishMarketplaceBotInput {
  agentId: string;
  name?: string;
  summary?: string;
  description?: string;
  category?: string;
  tags?: string[];
  visibility?: "org" | "public";
  authorName?: string;
}

export interface PublishMarketplaceSkillInput {
  skillId: string;
  name?: string;
  summary?: string;
  description?: string;
  category?: string;
  tags?: string[];
  visibility?: "org" | "public";
  authorName?: string;
}

export interface PublishListingVersionInput {
  agentId?: string;
  skillId?: string;
  name?: string;
  summary?: string;
  description?: string;
  category?: string;
  tags?: string[];
  visibility?: "org" | "public";
  authorName?: string;
}

export interface MarketplaceAgentSyncResult {
  agentId: string;
  updated: boolean;
  fromVersion: number;
  toVersion: number;
  updatedParts: schema.MarketplaceBotPart[];
  keptCustomParts: schema.MarketplaceBotPart[];
  addedSkills: string[];
  preservedDisabledSkills: string[];
  origin: MarketplaceOriginView;
}

export interface MarketplaceSkillSyncResult {
  skillId: string;
  updated: boolean;
  fromVersion: number;
  toVersion: number;
  updatedParts: schema.MarketplaceSkillPart[];
  keptCustomParts: schema.MarketplaceSkillPart[];
  origin: MarketplaceOriginView;
}

export interface MarketplaceOrgSyncResult {
  agents: MarketplaceAgentSyncResult[];
  skills: MarketplaceSkillSyncResult[];
}
