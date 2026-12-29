import type {
  MarketplaceAppearance,
  MarketplaceBotView,
  MarketplaceCategory,
  MarketplaceEditableAgent,
  MarketplaceOriginView,
  MarketplacePermissions,
  MarketplaceSkillView,
  MarketplaceOperationMember as OperationMember,
  MarketplaceOperationView as OperationView,
} from "@dougbot/tokens/marketplace";
import type { ApiRule } from "../api/types";

export * from "@dougbot/tokens/marketplace";

export type MarketplaceBotPart = "name" | "description" | "instructions" | "skills" | "knowledge";
export type MarketplaceSkillPart = "name" | "description" | "instructions";

export type MarketplaceOperationView = OperationView<ApiRule>;
export type MarketplaceOperationMember = OperationMember<ApiRule>;

export interface InstallMarketplaceOperationInput {
  project: string;
  startNow?: boolean;
  locale?: string;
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

export interface PublishMarketplaceBotInput extends Omit<PublishMarketplaceVersionInput, "agentId" | "skillId"> {
  agentId: string;
}

export interface PublishMarketplaceSkillInput extends Omit<PublishMarketplaceVersionInput, "agentId" | "skillId"> {
  skillId: string;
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
