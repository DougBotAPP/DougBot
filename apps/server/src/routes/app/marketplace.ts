import {
  deleteMarketplaceListing,
  importMarketplaceBot,
  importMarketplaceSkill,
  listMarketplaceCatalog,
  MARKETPLACE_CATEGORIES,
  type MarketplaceDeps,
  previewBotPublish,
  publishBotToMarketplace,
  publishSkillToMarketplace,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  security,
} from "./context";

/**
 * Marketplace of Bots and Skills HTTP routes (docs/adr/doug-0114-marketplace-bots-skills.md).
 */

const tags = ["Marketplace"];

const MarketplaceCategory = z.enum(MARKETPLACE_CATEGORIES).openapi("MarketplaceCategory");

const MarketplaceAppearance = z
  .object({
    color: z.string(),
    eyes: z.string(),
    accessory: z.string(),
    shape: z.string().optional(),
  })
  .openapi("MarketplaceAppearance");

const MarketplaceKnowledgeItem = z
  .object({
    kind: z.enum(["rule", "lesson", "fact", "preference", "note"]),
    title: z.string(),
    content: z.string(),
    pinned: z.boolean().optional(),
  })
  .openapi("MarketplaceKnowledgeItem");

const MarketplaceBundledSkill = z
  .object({
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    body: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .openapi("MarketplaceBundledSkill");

const MarketplaceBotReference = z
  .object({
    id: z.string(),
    name: z.string(),
    handle: z.string(),
  })
  .openapi("MarketplaceBotReference");

const MarketplaceBotView = z
  .object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    handle: z.string(),
    role: z.string(),
    summary: z.string(),
    description: z.string(),
    category: z.string(),
    tags: z.array(z.string()),
    appearance: MarketplaceAppearance.nullable(),
    instructions: z.string(),
    knowledge: z.array(MarketplaceKnowledgeItem),
    skills: z.array(MarketplaceBundledSkill),
    authorName: z.string(),
    source: z.enum(["builtin", "listing"]),
    visibility: z.enum(["curated", "org", "public"]),
    installed: z.boolean(),
    installedAgentId: z.uuid().nullable(),
    installCount: z.number(),
    canDelete: z.boolean(),
    createdAt: z.string().nullable(),
  })
  .openapi("MarketplaceBotView");

const MarketplaceSkillView = z
  .object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    summary: z.string(),
    description: z.string(),
    body: z.string(),
    category: z.string(),
    tags: z.array(z.string()),
    authorName: z.string(),
    source: z.enum(["builtin", "listing"]),
    visibility: z.enum(["curated", "org", "public"]),
    installed: z.boolean(),
    installedSkillId: z.uuid().nullable(),
    assignedAgentIds: z.array(z.uuid()),
    installCount: z.number(),
    usedByBots: z.array(MarketplaceBotReference),
    canDelete: z.boolean(),
    createdAt: z.string().nullable(),
  })
  .openapi("MarketplaceSkillView");

const MarketplaceEditableAgent = z
  .object({
    id: z.uuid(),
    name: z.string(),
    handle: z.string(),
    role: z.string(),
    appearance: MarketplaceAppearance.nullable(),
    photo: z.string().nullable(),
    isRightHand: z.boolean(),
    enabledSkillIds: z.array(z.uuid()),
    enabledSkillSlugs: z.array(z.string()),
  })
  .openapi("MarketplaceEditableAgent");

const MarketplacePermissions = z
  .object({
    canImportBots: z.boolean(),
    canInstallTeamSkills: z.boolean(),
    canPublish: z.boolean(),
  })
  .openapi("MarketplacePermissions");

const MarketplaceCatalog = z
  .object({
    categories: z.array(MarketplaceCategory),
    bots: z.array(MarketplaceBotView),
    skills: z.array(MarketplaceSkillView),
    editableAgents: z.array(MarketplaceEditableAgent),
    permissions: MarketplacePermissions,
  })
  .openapi("MarketplaceCatalog");

const MarketplaceImportedAgent = z
  .object({
    id: z.uuid(),
    name: z.string(),
    handle: z.string(),
    role: z.string(),
    instructions: z.string(),
    model: z.string(),
    ownerUserId: z.string().nullable(),
    appearance: MarketplaceAppearance.nullable(),
    photo: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("MarketplaceImportedAgent");

const MarketplaceImportedSkill = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string(),
    body: z.string(),
    version: z.number(),
    ownerUserId: z.string().nullable(),
    defaultForNewAgents: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("MarketplaceImportedSkill");

const ImportMarketplaceBotResponse = z
  .object({
    agent: MarketplaceImportedAgent,
    skills: z.array(MarketplaceImportedSkill),
    knowledgeCount: z.number(),
    renamedHandle: z.boolean(),
    installId: z.uuid(),
  })
  .openapi("ImportMarketplaceBotResponse");

const ImportMarketplaceSkillResponse = z
  .object({
    skill: MarketplaceImportedSkill,
    assignedAgentIds: z.array(z.uuid()),
    alreadyAssignedAgentIds: z.array(z.uuid()),
    created: z.boolean(),
    installId: z.uuid(),
  })
  .openapi("ImportMarketplaceSkillResponse");

const MarketplaceListingSummary = z
  .object({
    id: z.uuid(),
    itemId: z.string(),
    kind: z.enum(["bot", "skill"]),
    slug: z.string(),
    name: z.string(),
    summary: z.string(),
    description: z.string(),
    category: z.string(),
    tags: z.array(z.string()),
    visibility: z.enum(["org", "public"]),
    authorName: z.string(),
    installCount: z.number(),
    createdAt: z.string(),
  })
  .openapi("MarketplaceListingSummary");

const MarketplaceBotPublishPreview = z
  .object({
    agentId: z.uuid(),
    name: z.string(),
    handle: z.string(),
    role: z.string(),
    instructions: z.string(),
    knowledge: z.array(MarketplaceKnowledgeItem),
    skills: z.array(MarketplaceBundledSkill),
    skippedPrivateMemories: z.number(),
    skippedSecretItems: z.number(),
    skippedSkills: z.number(),
  })
  .openapi("MarketplaceBotPublishPreview");

const ItemParams = OrgParams.extend({
  itemId: z.string().min(1).max(120),
});

const ListingParams = OrgParams.extend({
  listingId: z.uuid(),
});

const AgentParams = OrgParams.extend({
  agentId: z.uuid(),
});

const toImportedSkill = (s: {
  id: string;
  name: string;
  description: string;
  body: string;
  version: number;
  ownerUserId: string | null;
  defaultForNewAgents: boolean;
  createdAt: string;
  updatedAt: string;
}) => ({
  id: s.id,
  name: s.name,
  description: s.description,
  body: s.body,
  version: s.version,
  ownerUserId: s.ownerUserId,
  defaultForNewAgents: s.defaultForNewAgents,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

export function marketplaceRoutes(deps: AppDeps) {
  const { db } = deps;
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));

  const marketplaceDeps = (): MarketplaceDeps => {
    const blobs = deps.extras?.artifacts?.blobs;
    if (!blobs) throw new Error("storage is not configured on this server");
    return {
      db,
      blobs,
      pubsub: deps.adapters.pubsub,
    };
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/marketplace",
      tags,
      security,
      summary: "List marketplace bots, skills, editable agents, and permissions",
      request: {
        params: OrgParams,
        query: z.object({
          kind: z.enum(["all", "bot", "skill"]).optional(),
          category: z.string().max(40).optional(),
          q: z.string().max(200).optional(),
          locale: z.string().max(20).optional(),
        }),
      },
      responses: { 200: json(MarketplaceCatalog), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const query = c.req.valid("query");
      const catalog = await listMarketplaceCatalog(db, c.get("user").id, orgId, query);
      return c.json(catalog, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/marketplace/bots/{itemId}/import",
      tags,
      security,
      summary: "Import a marketplace bot into the workspace with its knowledge and bundled skills",
      request: {
        params: ItemParams,
        body: body(
          z.object({
            name: z.string().trim().min(1).max(120).optional(),
            handle: z.string().trim().min(1).max(40).optional(),
            includeSkills: z.boolean().optional(),
            includeKnowledge: z.boolean().optional(),
            locale: z.string().max(20).optional(),
          }),
        ),
      },
      responses: { 201: json(ImportMarketplaceBotResponse, "Imported"), ...errors },
    }),
    async (c) => {
      const { orgId, itemId } = c.req.valid("param");
      const input = c.req.valid("json");
      const result = await importMarketplaceBot(marketplaceDeps(), c.get("user").id, orgId, itemId, input);
      return c.json(
        {
          agent: {
            id: result.agent.id,
            name: result.agent.name,
            handle: result.agent.handle,
            role: result.agent.role,
            instructions: result.agent.instructions,
            model: result.agent.model,
            ownerUserId: result.agent.ownerUserId,
            appearance:
              (result.agent.appearance as {
                color: string;
                eyes: string;
                accessory: string;
                shape?: string;
              } | null) ?? null,
            photo: result.agent.photo ?? null,
            createdAt: result.agent.createdAt.toISOString(),
          },
          skills: result.skills.map(toImportedSkill),
          knowledgeCount: result.knowledgeCount,
          renamedHandle: result.renamedHandle,
          installId: result.installId,
        },
        201,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/marketplace/skills/{itemId}/import",
      tags,
      security,
      summary: "Install a marketplace skill and optionally enable it on selected editable agents",
      request: {
        params: ItemParams,
        body: body(
          z.object({
            agentIds: z.array(z.uuid()).max(200).optional(),
            personal: z.boolean().optional(),
            defaultForNewAgents: z.boolean().optional(),
            overwrite: z.boolean().optional(),
            locale: z.string().max(20).optional(),
          }),
        ),
      },
      responses: { 201: json(ImportMarketplaceSkillResponse, "Imported"), ...errors },
    }),
    async (c) => {
      const { orgId, itemId } = c.req.valid("param");
      const input = c.req.valid("json");
      const result = await importMarketplaceSkill(marketplaceDeps(), c.get("user").id, orgId, itemId, input);
      return c.json(
        {
          skill: toImportedSkill(result.skill),
          assignedAgentIds: result.assignedAgentIds,
          alreadyAssignedAgentIds: result.alreadyAssignedAgentIds,
          created: result.created,
          installId: result.installId,
        },
        201,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/marketplace/publish-preview/bot/{agentId}",
      tags,
      security,
      summary: "Preview the filtered instructions, knowledge, and team skills of a bot before publishing",
      request: { params: AgentParams },
      responses: { 200: json(MarketplaceBotPublishPreview), ...errors },
    }),
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      const preview = await previewBotPublish(db, c.get("user").id, orgId, agentId);
      return c.json(preview, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/marketplace/publish/bot",
      tags,
      security,
      summary: "Publish a workspace agent to the marketplace",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            agentId: z.uuid(),
            name: z.string().trim().min(1).max(120).optional(),
            summary: z.string().trim().max(300).optional(),
            description: z.string().trim().max(4000).optional(),
            category: MarketplaceCategory.optional(),
            tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
            visibility: z.enum(["org", "public"]).optional(),
            authorName: z.string().trim().max(80).optional(),
          }),
        ),
      },
      responses: { 201: json(MarketplaceListingSummary, "Published"), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const listing = await publishBotToMarketplace(db, c.get("user").id, orgId, c.req.valid("json"));
      return c.json(listing, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/marketplace/publish/skill",
      tags,
      security,
      summary: "Publish a workspace team skill to the marketplace",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            skillId: z.uuid(),
            name: z.string().trim().min(1).max(120).optional(),
            summary: z.string().trim().max(300).optional(),
            description: z.string().trim().max(4000).optional(),
            category: MarketplaceCategory.optional(),
            tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
            visibility: z.enum(["org", "public"]).optional(),
            authorName: z.string().trim().max(80).optional(),
          }),
        ),
      },
      responses: { 201: json(MarketplaceListingSummary, "Published"), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const listing = await publishSkillToMarketplace(db, c.get("user").id, orgId, c.req.valid("json"));
      return c.json(listing, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/marketplace/listings/{listingId}",
      tags,
      security,
      summary: "Delete a workspace marketplace listing",
      request: { params: ListingParams },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId, listingId } = c.req.valid("param");
      await deleteMarketplaceListing(db, c.get("user").id, orgId, listingId);
      return c.body(null, 204);
    },
  );

  return app;
}
