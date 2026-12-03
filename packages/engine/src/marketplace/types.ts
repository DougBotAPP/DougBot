import type { schema } from "@dougbot/db";
import type { Agent } from "../agents";
import type { SkillDetail } from "../skills";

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

export type MarketplaceKnowledgeItem = schema.MarketplaceKnowledgeItem;
export type MarketplaceBundledSkill = schema.MarketplaceBundledSkill;
export type MarketplaceBotPayload = schema.MarketplaceBotPayload;
export type MarketplaceSkillPayload = schema.MarketplaceSkillPayload;

export interface MarketplaceAppearance {
  color: string;
  eyes: string;
  accessory: string;
  shape?: string;
}

export interface MarketplaceBotReference {
  id: string;
  name: string;
  handle: string;
}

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
  source: "builtin" | "listing";
  visibility: "curated" | "org" | "public";
  installed: boolean;
  installedAgentId: string | null;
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
  source: "builtin" | "listing";
  visibility: "curated" | "org" | "public";
  installed: boolean;
  installedSkillId: string | null;
  assignedAgentIds: string[];
  installCount: number;
  usedByBots: MarketplaceBotReference[];
  canDelete: boolean;
  createdAt: string | null;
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
  canImportBots: boolean;
  canInstallTeamSkills: boolean;
  canPublish: boolean;
}

export interface MarketplaceCatalogView {
  categories: MarketplaceCategory[];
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
  locale?: string | null;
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
  locale?: string | null;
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
