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
import type { ApiRule } from "../api/types";

export * from "@dougbot/tokens/marketplace";

export type MarketplaceBotPart = "name" | "description" | "instructions" | "skills" | "knowledge";
export type MarketplaceSkillPart = "name" | "description" | "instructions";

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
  syncedAt: string | null;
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
  /** Connector presets the team works best with, in order. */
  connectors: string[];
  members: MarketplaceOperationMember[];
}

export interface MarketplaceOperationMember {
  key: string;
  title: string;
  lead: boolean;
  role: string;
  summary: string;
  appearance: MarketplaceAppearance | null;
  skills: { slug: string; name: string }[];
  /** `rule`: the cron as a rule, said by `ruleSentence`; null where none says it. */
  routines: { name: string; cron: string; rule: ApiRule | null }[];
}

export interface InstallMarketplaceOperationInput {
  project: string;
  startNow?: boolean;
  locale?: string;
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

export interface MarketplaceCatalogView {
  categories: MarketplaceCategory[];
  /** Absent from an older server. */
  operations?: MarketplaceOperationView[];
  bots: MarketplaceBotView[];
  skills: MarketplaceSkillView[];
  editableAgents: MarketplaceEditableAgent[];
  permissions: MarketplacePermissions;
}

export interface MarketplaceCatalogQuery {
  kind?: "all" | "bot" | "skill";
  category?: string;
  q?: string;
  locale?: string;
}

export interface ImportMarketplaceBotInput {
  name?: string;
  handle?: string;
  includeSkills?: boolean;
  includeKnowledge?: boolean;
  autoUpdate?: boolean;
  locale?: string;
}

export interface MarketplaceImportedAgent {
  id: string;
  name: string;
  handle: string;
  role: string;
  instructions: string;
  model: string;
  ownerUserId: string | null;
  appearance: MarketplaceAppearance | null;
  photo: string | null;
  createdAt: string;
}

export interface MarketplaceImportedSkill {
  id: string;
  name: string;
  description: string;
  body: string;
  version: number;
  ownerUserId: string | null;
  defaultForNewAgents: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ImportMarketplaceBotResult {
  agent: MarketplaceImportedAgent;
  skills: MarketplaceImportedSkill[];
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
  locale?: string;
}

export interface ImportMarketplaceSkillResult {
  skill: MarketplaceImportedSkill;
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
  category?: MarketplaceCategory;
  tags?: string[];
  visibility?: "org" | "public";
  authorName?: string;
}

export interface PublishMarketplaceSkillInput {
  skillId: string;
  name?: string;
  summary?: string;
  description?: string;
  category?: MarketplaceCategory;
  tags?: string[];
  visibility?: "org" | "public";
  authorName?: string;
}

export interface PublishMarketplaceVersionInput {
  agentId?: string;
  skillId?: string;
  name?: string;
  summary?: string;
  description?: string;
  category?: MarketplaceCategory;
  tags?: string[];
  visibility?: "org" | "public";
  authorName?: string;
}

export interface MarketplaceAgentSyncResult {
  agentId: string;
  updated: boolean;
  fromVersion: number;
  toVersion: number;
  updatedParts: MarketplaceBotPart[];
  keptCustomParts: MarketplaceBotPart[];
  addedSkills: string[];
  preservedDisabledSkills: string[];
  origin: MarketplaceOriginView;
}

export interface MarketplaceSkillSyncResult {
  skillId: string;
  updated: boolean;
  fromVersion: number;
  toVersion: number;
  updatedParts: MarketplaceSkillPart[];
  keptCustomParts: MarketplaceSkillPart[];
  origin: MarketplaceOriginView;
}

export interface MarketplaceOrgSyncResult {
  agents: MarketplaceAgentSyncResult[];
  skills: MarketplaceSkillSyncResult[];
}

/** A bot's or a skill's public link (doug-0114 addendum 2026-12-10). */
export interface MarketplaceShare {
  listingId: string;
  kind: "bot" | "skill";
  shareId: string;
  /** `<PUBLIC_URL>/s/<shareId>`. */
  url: string;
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

export interface ImportSharedMarketplaceItemInput {
  handle?: string;
  /** A skill's agents. */
  agentIds?: string[];
  locale?: string;
}

export interface ImportSharedMarketplaceItemResult {
  kind: "bot" | "skill";
  agentId: string | null;
  skillId: string | null;
  renamedHandle: boolean;
}
