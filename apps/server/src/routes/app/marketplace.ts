import {
  deleteMarketplaceListing,
  importMarketplaceBot,
  importMarketplaceSkill,
  importSharedMarketplaceItem,
  installMarketplaceOperation,
  listMarketplaceCatalog,
  MARKETPLACE_CATEGORIES,
  type MarketplaceDeps,
  type MarketplaceShare as MarketplaceShareResult,
  NotFoundError,
  OPERATION_PROJECT_MAX,
  PUBLIC_ITEM_ID,
  previewBotPublish,
  previewOf,
  publicMarketplaceCatalog,
  publicMarketplaceItem,
  publishBotToMarketplace,
  publishMarketplaceListingVersion,
  publishSkillToMarketplace,
  reportSharedItem,
  SHARE_ID_PATTERN,
  setMarketplaceAgentAutoUpdate,
  setMarketplaceSkillAutoUpdate,
  shareAddress,
  sharedMarketplaceItem,
  shareMarketplaceListing,
  shareMarketplaceSource,
  submitListingToFeed,
  syncMarketplaceAgent,
  syncMarketplaceSkill,
  syncOrgMarketplaceInstalls,
  TooManyError,
  unshareMarketplaceListing,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { sessionUser } from "../../auth";
import { requestLimitIp } from "../../http/client-ip";
import { marketplaceFeedSourceOf } from "../../marketplace-feed";
import {
  type AppDeps,
  body,
  described,
  OrgParams,
  objectBody,
  organizationRoutes,
  requireSession,
  returns,
  scalar,
  security,
} from "./context";
import { MarketplaceOrigin } from "./schemas";

/**
 * Marketplace of Bots and Skills HTTP routes (docs/adr/doug-0114-marketplace-bots-skills.md).
 */

const tags = ["Marketplace"];

const MarketplaceCategory = z.enum(MARKETPLACE_CATEGORIES).openapi("MarketplaceCategory");

const MarketplaceAppearance = z
  .object({
    color: scalar.text,
    eyes: scalar.text,
    accessory: scalar.text,
    shape: scalar.optionalText,
  })
  .openapi("MarketplaceAppearance");

const MarketplaceKnowledgeItem = z
  .object({
    kind: z.enum(["rule", "lesson", "fact", "preference", "note"]),
    title: scalar.text,
    content: scalar.text,
    pinned: scalar.optionalBoolean,
  })
  .openapi("MarketplaceKnowledgeItem");

const MarketplaceBundledSkill = z
  .object({
    slug: scalar.text,
    name: scalar.text,
    description: scalar.text,
    body: scalar.text,
    metadata: z.record(scalar.text, z.unknown()).optional(),
  })
  .openapi("MarketplaceBundledSkill");

const MarketplaceBotReference = z
  .object({
    id: scalar.text,
    name: scalar.text,
    handle: scalar.text,
  })
  .openapi("MarketplaceBotReference");

const MarketplaceFeedSubmission = z
  .object({
    state: z.enum(["pending", "approved", "rejected", "superseded"]),
    version: described.integer("The listing's version that was sent."),
    note: described.nullableText("What the reviewer said, when they did."),
    sentAt: scalar.text,
  })
  .openapi("MarketplaceFeedSubmission", {
    description:
      "Where this workspace's listing stands on its way to every DougBot server (docs/adr/doug-0151-marketplace-feed.md).",
  });

const MarketplaceBotView = z
  .object({
    id: scalar.text,
    slug: scalar.text,
    name: scalar.text,
    handle: scalar.text,
    role: scalar.text,
    summary: scalar.text,
    description: scalar.text,
    category: scalar.text,
    tags: z.array(scalar.text),
    appearance: MarketplaceAppearance.nullable(),
    instructions: scalar.text,
    knowledge: z.array(MarketplaceKnowledgeItem),
    skills: z.array(MarketplaceBundledSkill),
    authorName: scalar.text,
    source: z.enum(["builtin", "listing", "feed"]),
    visibility: z.enum(["curated", "org", "public"]),
    version: scalar.integer,
    installed: scalar.boolean,
    installedAgentId: scalar.nullableUuid,
    installedVersion: scalar.nullableInteger,
    updateAvailable: scalar.boolean,
    canPublishVersion: scalar.boolean,
    sourceAgentId: z.uuid().nullable().optional(),
    feed: MarketplaceFeedSubmission.nullable().optional(),
    shareId: z.string().nullable().optional(),
    installCount: scalar.number,
    canDelete: scalar.boolean,
    createdAt: scalar.nullableText,
  })
  .openapi("MarketplaceBotView");

const MarketplaceSkillView = z
  .object({
    id: scalar.text,
    slug: scalar.text,
    name: scalar.text,
    summary: scalar.text,
    description: scalar.text,
    body: scalar.text,
    category: scalar.text,
    tags: z.array(scalar.text),
    authorName: scalar.text,
    source: z.enum(["builtin", "listing", "feed"]),
    visibility: z.enum(["curated", "org", "public"]),
    version: scalar.integer,
    installed: scalar.boolean,
    installedSkillId: scalar.nullableUuid,
    installedVersion: scalar.nullableInteger,
    updateAvailable: scalar.boolean,
    canPublishVersion: scalar.boolean,
    sourceSkillId: z.uuid().nullable().optional(),
    feed: MarketplaceFeedSubmission.nullable().optional(),
    shareId: z.string().nullable().optional(),
    assignedAgentIds: z.array(scalar.uuid),
    installCount: scalar.number,
    usedByBots: z.array(MarketplaceBotReference),
    canDelete: scalar.boolean,
    createdAt: scalar.nullableText,
  })
  .openapi("MarketplaceSkillView");

const MarketplaceEditableAgent = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    handle: scalar.text,
    role: scalar.text,
    appearance: MarketplaceAppearance.nullable(),
    photo: scalar.nullableText,
    isRightHand: scalar.boolean,
    enabledSkillIds: z.array(scalar.uuid),
    enabledSkillSlugs: z.array(scalar.text),
  })
  .openapi("MarketplaceEditableAgent");

const MarketplacePermissions = z
  .object({
    canSendToFeed: described.optionalBoolean(
      "Whether this server reads the Marketplace feed, so a listing can go to every server.",
    ),
    canImportBots: scalar.boolean,
    canInstallTeamSkills: scalar.boolean,
    canPublish: scalar.boolean,
  })
  .openapi("MarketplacePermissions");

const MarketplaceOperationView = z
  .object({
    guide: z
      .object({ indicators: z.array(scalar.text), examples: z.array(scalar.text), checklist: z.array(scalar.text) })
      .optional(),
    installedLeadId: scalar.optionalUuid,
    id: scalar.text,
    slug: scalar.text,
    name: scalar.text,
    summary: scalar.text,
    description: scalar.text,
    category: scalar.text,
    tags: z.array(scalar.text),
    authorName: scalar.text,
    connectors: z.array(scalar.text),
    members: z.array(
      z.object({
        key: scalar.text,
        title: scalar.text,
        lead: scalar.boolean,
        role: scalar.text,
        summary: scalar.text,
        appearance: MarketplaceAppearance.nullable(),
        skills: z.array(z.object({ slug: scalar.text, name: scalar.text })),
        routines: z.array(
          z.object({ name: scalar.text, cron: scalar.text, rule: z.record(scalar.text, z.unknown()).nullable() }),
        ),
      }),
    ),
  })
  .openapi("MarketplaceOperationView");

const InstallMarketplaceOperationResponse = z
  .object({
    project: scalar.text,
    agents: z.array(
      z.object({ id: scalar.uuid, name: scalar.text, handle: scalar.text, key: scalar.text, lead: scalar.boolean }),
    ),
    routineIds: z.array(scalar.uuid),
    pausedRoutines: scalar.integer,
    folderId: scalar.nullableText,
    connectors: z.array(scalar.text),
  })
  .openapi("InstallMarketplaceOperationResponse");

const MarketplaceCatalog = z
  .object({
    categories: z.array(MarketplaceCategory),
    operations: z.array(MarketplaceOperationView),
    bots: z.array(MarketplaceBotView),
    skills: z.array(MarketplaceSkillView),
    editableAgents: z.array(MarketplaceEditableAgent),
    permissions: MarketplacePermissions,
  })
  .openapi("MarketplaceCatalog");

const MarketplaceImportedAgent = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    handle: scalar.text,
    role: scalar.text,
    instructions: scalar.text,
    model: scalar.text,
    ownerUserId: scalar.nullableText,
    appearance: MarketplaceAppearance.nullable(),
    photo: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("MarketplaceImportedAgent");

const MarketplaceImportedSkill = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    description: scalar.text,
    body: scalar.text,
    version: scalar.number,
    ownerUserId: scalar.nullableText,
    defaultForNewAgents: scalar.boolean,
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("MarketplaceImportedSkill");

const ImportMarketplaceBotResponse = z
  .object({
    agent: MarketplaceImportedAgent,
    skills: z.array(MarketplaceImportedSkill),
    knowledgeCount: scalar.number,
    renamedHandle: scalar.boolean,
    installId: scalar.uuid,
  })
  .openapi("ImportMarketplaceBotResponse");

const ImportMarketplaceSkillResponse = z
  .object({
    skill: MarketplaceImportedSkill,
    assignedAgentIds: z.array(scalar.uuid),
    alreadyAssignedAgentIds: z.array(scalar.uuid),
    created: scalar.boolean,
    installId: scalar.uuid,
  })
  .openapi("ImportMarketplaceSkillResponse");

const MarketplaceListingSummary = z
  .object({
    id: scalar.uuid,
    itemId: scalar.text,
    kind: z.enum(["bot", "skill"]),
    slug: scalar.text,
    name: scalar.text,
    summary: scalar.text,
    description: scalar.text,
    category: scalar.text,
    tags: z.array(scalar.text),
    visibility: z.enum(["org", "public"]),
    authorName: scalar.text,
    version: scalar.integer,
    installCount: scalar.number,
    createdAt: scalar.text,
  })
  .openapi("MarketplaceListingSummary");

const MarketplaceBotPartEnum = z.enum(["name", "description", "instructions", "skills", "knowledge"]);
const MarketplaceSkillPartEnum = z.enum(["name", "description", "instructions"]);

const MarketplaceAgentSyncResult = z
  .object({
    agentId: scalar.uuid,
    updated: scalar.boolean,
    fromVersion: scalar.integer,
    toVersion: scalar.integer,
    updatedParts: z.array(MarketplaceBotPartEnum),
    keptCustomParts: z.array(MarketplaceBotPartEnum),
    addedSkills: z.array(scalar.text),
    preservedDisabledSkills: z.array(scalar.text),
    origin: MarketplaceOrigin,
  })
  .openapi("MarketplaceAgentSyncResult");

const MarketplaceSkillSyncResult = z
  .object({
    skillId: scalar.uuid,
    updated: scalar.boolean,
    fromVersion: scalar.integer,
    toVersion: scalar.integer,
    updatedParts: z.array(MarketplaceSkillPartEnum),
    keptCustomParts: z.array(MarketplaceSkillPartEnum),
    origin: MarketplaceOrigin,
  })
  .openapi("MarketplaceSkillSyncResult");

const MarketplaceOrgSyncResult = z
  .object({
    agents: z.array(MarketplaceAgentSyncResult),
    skills: z.array(MarketplaceSkillSyncResult),
  })
  .openapi("MarketplaceOrgSyncResult");

const MarketplaceBotPublishPreview = z
  .object({
    agentId: scalar.uuid,
    name: scalar.text,
    handle: scalar.text,
    role: scalar.text,
    instructions: scalar.text,
    knowledge: z.array(MarketplaceKnowledgeItem),
    skills: z.array(MarketplaceBundledSkill),
    skippedPrivateMemories: scalar.number,
    skippedSecretItems: scalar.number,
    skippedSkills: scalar.number,
  })
  .openapi("MarketplaceBotPublishPreview");

const MarketplaceShare = z
  .object({
    listingId: scalar.uuid,
    kind: z.enum(["bot", "skill"]),
    shareId: scalar.text,
    url: scalar.text,
  })
  .openapi("MarketplaceShare");

const SharedMarketplaceItem = z
  .object({
    shareId: scalar.text,
    kind: z.enum(["bot", "skill"]),
    name: scalar.text,
    summary: scalar.text,
    description: scalar.text,
    category: scalar.text,
    tags: z.array(scalar.text),
    authorName: scalar.text,
    version: scalar.integer,
    installCount: scalar.number,
    updatedAt: scalar.text,
    bot: z
      .object({
        handle: scalar.text,
        role: scalar.text,
        instructions: scalar.text,
        appearance: MarketplaceAppearance.nullable(),
        skills: z.array(z.object({ slug: scalar.text, name: scalar.text, description: scalar.text })),
        knowledgeCount: scalar.integer,
      })
      .nullable(),
    skill: z.object({ slug: scalar.text, description: scalar.text, body: scalar.text }).nullable(),
    preview: scalar.boolean,
  })
  .openapi("SharedMarketplaceItem");

const ShareParams = z.object({ shareId: z.string().regex(SHARE_ID_PATTERN) });

const PublicMarketplaceItem = SharedMarketplaceItem.omit({ shareId: true })
  .extend({
    id: scalar.text,
    shareId: z
      .string()
      .nullable()
      .describe("A listing's public link, by which another server opens it; null for an item every server has."),
  })
  .openapi("PublicMarketplaceItem");

const PublicMarketplaceCard = z
  .object({
    id: scalar.text,
    kind: z.enum(["bot", "skill"]),
    name: scalar.text,
    summary: scalar.text,
    category: scalar.text,
    tags: z.array(scalar.text),
    authorName: scalar.text,
    installCount: scalar.number,
    bot: z.object({ handle: scalar.text, role: scalar.text, appearance: MarketplaceAppearance.nullable() }).nullable(),
  })
  .openapi("PublicMarketplaceCard");

const PublicLocale = z.object({ locale: z.string().max(20).optional() });

/** Reports from one address: a few, so nobody takes a link down by flooding its operator. */
const SHARE_REPORTS_PER_IP = { limit: 10, windowMs: 60 * 60_000 };

/** Opening a shared bot's or skill's page, per address: generous for a person, a wall for a scraper. */
export const SHARED_ITEM_PER_IP = { limit: 120, windowMs: 60_000 };

const ItemParams = OrgParams.extend({
  itemId: z.string().min(1).max(120),
});

const ListingParams = OrgParams.extend({
  listingId: scalar.uuid,
});

const AgentParams = OrgParams.extend({
  agentId: scalar.uuid,
});

const SkillParams = OrgParams.extend({
  skillId: scalar.uuid,
});

const AutoUpdateBody = z.object({
  autoUpdate: scalar.boolean,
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
  const { app, workspace } = organizationRoutes(deps, tags);

  const feedSource = marketplaceFeedSourceOf(deps.config, deps.extras?.marketplaceFeedFetch);

  const marketplaceDeps = (): MarketplaceDeps => {
    const blobs = deps.extras?.artifacts?.blobs;
    if (!blobs) throw new Error("storage is not configured on this server");
    return {
      db,
      blobs,
      pubsub: deps.adapters.pubsub,
    };
  };

  workspace.get(
    "/marketplace",
    {
      summary: "List marketplace bots, skills, editable agents, and permissions",
      query: z.object({
        kind: z.enum(["all", "bot", "skill"]).optional(),
        category: z.string().max(40).optional(),
        q: z.string().max(200).optional(),
        locale: z.string().max(20).optional(),
      }),
      responses: returns.ok(MarketplaceCatalog),
    },
    async (c, { orgId }, userId) => {
      const query = c.req.valid("query");
      const catalog = await listMarketplaceCatalog(db, userId, orgId, {
        ...query,
        feed: feedSource !== null,
      });
      return c.json(catalog, 200);
    },
  );

  workspace.post(
    "/marketplace/bots/{itemId}/import",
    {
      summary: "Import a marketplace bot into the workspace with its knowledge and bundled skills",
      params: ItemParams,
      body: objectBody({
        name: z.string().trim().min(1).max(120).optional(),
        handle: z.string().trim().min(1).max(40).optional(),
        includeSkills: scalar.optionalBoolean,
        includeKnowledge: scalar.optionalBoolean,
        autoUpdate: scalar.optionalBoolean,
        locale: z.string().max(20).optional(),
      }),
      responses: returns.created(ImportMarketplaceBotResponse, "Imported"),
    },
    async (c, { orgId, itemId }, userId) => {
      const input = c.req.valid("json");
      const result = await importMarketplaceBot(marketplaceDeps(), userId, orgId, itemId, input);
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

  workspace.post(
    "/marketplace/operations/{itemId}/install",
    {
      summary: "Install a marketplace operation: its whole team for one project, with routines and a sidebar category",
      params: ItemParams,
      body: objectBody({
        project: z.string().trim().min(1).max(OPERATION_PROJECT_MAX),
        startNow: scalar.optionalBoolean,
        locale: z.string().max(20).optional(),
      }),
      responses: returns.created(InstallMarketplaceOperationResponse, "Installed"),
    },
    async (c, { orgId, itemId }, userId) => {
      const input = c.req.valid("json");
      const result = await installMarketplaceOperation(
        { ...marketplaceDeps(), pubsub: deps.adapters.pubsub },
        userId,
        orgId,
        itemId,
        input,
      );
      return c.json(result, 201);
    },
  );

  workspace.post(
    "/marketplace/skills/{itemId}/import",
    {
      summary: "Install a marketplace skill and optionally enable it on selected editable agents",
      params: ItemParams,
      body: objectBody({
        agentIds: z.array(scalar.uuid).max(200).optional(),
        personal: scalar.optionalBoolean,
        defaultForNewAgents: scalar.optionalBoolean,
        overwrite: scalar.optionalBoolean,
        autoUpdate: scalar.optionalBoolean,
        locale: z.string().max(20).optional(),
      }),
      responses: returns.created(ImportMarketplaceSkillResponse, "Imported"),
    },
    async (c, { orgId, itemId }, userId) => {
      const input = c.req.valid("json");
      const result = await importMarketplaceSkill(marketplaceDeps(), userId, orgId, itemId, input);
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

  workspace.get(
    "/marketplace/publish-preview/bot/{agentId}",
    {
      summary: "Preview the filtered instructions, knowledge, and team skills of a bot before publishing",
      params: AgentParams,
      responses: returns.ok(MarketplaceBotPublishPreview),
    },
    async (c, { orgId, agentId }, userId) => {
      const preview = await previewBotPublish(db, userId, orgId, agentId);
      return c.json(preview, 200);
    },
  );

  workspace.post(
    "/marketplace/publish/bot",
    {
      summary: "Publish a workspace agent to the marketplace",
      body: objectBody({
        agentId: scalar.uuid,
        name: z.string().trim().min(1).max(120).optional(),
        summary: z.string().trim().max(300).optional(),
        description: z.string().trim().max(4000).optional(),
        category: MarketplaceCategory.optional(),
        tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
        visibility: z.enum(["org", "public"]).optional(),
        authorName: z.string().trim().max(80).optional(),
      }),
      responses: returns.created(MarketplaceListingSummary, "Published"),
    },
    async (c, { orgId }, userId) => {
      const listing = await publishBotToMarketplace(db, userId, orgId, c.req.valid("json"));
      return c.json(listing, 201);
    },
  );

  workspace.post(
    "/marketplace/publish/skill",
    {
      summary: "Publish a workspace team skill to the marketplace",
      body: objectBody({
        skillId: scalar.uuid,
        name: z.string().trim().min(1).max(120).optional(),
        summary: z.string().trim().max(300).optional(),
        description: z.string().trim().max(4000).optional(),
        category: MarketplaceCategory.optional(),
        tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
        visibility: z.enum(["org", "public"]).optional(),
        authorName: z.string().trim().max(80).optional(),
      }),
      responses: returns.created(MarketplaceListingSummary, "Published"),
    },
    async (c, { orgId }, userId) => {
      const listing = await publishSkillToMarketplace(db, userId, orgId, c.req.valid("json"));
      return c.json(listing, 201);
    },
  );

  workspace.delete(
    "/marketplace/listings/{listingId}",
    {
      summary: "Delete a workspace marketplace listing",
      params: ListingParams,
      responses: returns.done,
    },
    async (c, { orgId, listingId }, userId) => {
      await deleteMarketplaceListing(db, userId, orgId, listingId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/marketplace/listings/{listingId}/feed",
    {
      summary: "Send a workspace listing to every DougBot server, through the Marketplace feed's review",
      description:
        "Its publisher or an agent manager (docs/adr/doug-0151-marketplace-feed.md). The listing goes to the feed's review queue; once a person there approves it, every server that reads the feed offers it, and its later versions follow it there by themselves. 400 `marketplace_feed.off` on a server that reads no feed.",
      params: ListingParams,
      responses: returns.ok(MarketplaceFeedSubmission, "Where the submission stands"),
    },
    async (c, { orgId, listingId }, userId) => {
      const sent = await submitListingToFeed({ db }, feedSource, userId, orgId, listingId, new Date(), {
        unlisted: false,
      });
      return c.json({ state: sent.state, version: sent.version, note: sent.note, sentAt: sent.sentAt }, 200);
    },
  );

  workspace.post(
    "/marketplace/listings/{listingId}/versions",
    {
      summary: "Publish a new version of an existing marketplace listing and enqueue safe auto-sync",
      params: ListingParams,
      body: objectBody({
        agentId: scalar.optionalUuid,
        skillId: scalar.optionalUuid,
        name: z.string().trim().min(1).max(120).optional(),
        summary: z.string().trim().max(300).optional(),
        description: z.string().trim().max(4000).optional(),
        category: MarketplaceCategory.optional(),
        tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
        visibility: z.enum(["org", "public"]).optional(),
        authorName: z.string().trim().max(80).optional(),
      }),
      responses: returns.ok(MarketplaceListingSummary, "Published new version"),
    },
    async (c, { orgId, listingId }, userId) => {
      const listing = await publishMarketplaceListingVersion(db, userId, orgId, listingId, c.req.valid("json"));
      return c.json(listing, 200);
    },
  );

  workspace.post(
    "/marketplace/agents/{agentId}/sync",
    {
      summary: "Safely sync an installed agent with the latest Marketplace release using 3-way part hashes",
      params: AgentParams,
      responses: returns.ok(MarketplaceAgentSyncResult),
    },
    async (c, { orgId, agentId }, userId) => {
      const result = await syncMarketplaceAgent(marketplaceDeps(), userId, orgId, agentId);
      return c.json(result, 200);
    },
  );

  workspace.post(
    "/marketplace/skills/{skillId}/sync",
    {
      summary: "Safely sync an installed skill with the latest Marketplace release using 3-way part hashes",
      params: SkillParams,
      responses: returns.ok(MarketplaceSkillSyncResult),
    },
    async (c, { orgId, skillId }, userId) => {
      const result = await syncMarketplaceSkill(marketplaceDeps(), userId, orgId, skillId);
      return c.json(result, 200);
    },
  );

  workspace.post(
    "/marketplace/sync",
    {
      summary: "Safely sync all editable Marketplace agents and skills in the organization that have updates",
      responses: returns.ok(MarketplaceOrgSyncResult),
    },
    async (c, { orgId }, userId) => {
      const result = await syncOrgMarketplaceInstalls(marketplaceDeps(), userId, orgId);
      return c.json(result, 200);
    },
  );

  workspace.put(
    "/marketplace/agents/{agentId}/auto-update",
    {
      summary: "Enable or disable automatic 3-way Marketplace updates on an installed agent",
      params: AgentParams,
      body: body(AutoUpdateBody),
      responses: returns.object({ marketplace: MarketplaceOrigin.nullable() }),
    },
    async (c, { orgId, agentId }, userId) => {
      const { autoUpdate } = c.req.valid("json");
      const marketplace = await setMarketplaceAgentAutoUpdate(db, userId, orgId, agentId, autoUpdate);
      return c.json({ marketplace }, 200);
    },
  );

  workspace.put(
    "/marketplace/skills/{skillId}/auto-update",
    {
      summary: "Enable or disable automatic 3-way Marketplace updates on an installed skill",
      params: SkillParams,
      body: body(AutoUpdateBody),
      responses: returns.object({ marketplace: MarketplaceOrigin.nullable() }),
    },
    async (c, { orgId, skillId }, userId) => {
      const { autoUpdate } = c.req.valid("json");
      const marketplace = await setMarketplaceSkillAutoUpdate(db, userId, orgId, skillId, autoUpdate);
      return c.json({ marketplace }, 200);
    },
  );

  // A listing's public link (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10).
  // Where the server reads the Marketplace feed, links live on the feed's site, for every server (doug-0151 addendum).
  const shareDeps = { db, feed: feedSource };
  const shareOf = (share: MarketplaceShareResult) => ({
    listingId: share.listingId,
    kind: share.kind,
    shareId: share.shareId,
    url: shareAddress(share, deps.config.PUBLIC_URL, feedSource),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/marketplace-share/{shareId}",
      tags,
      summary: "A shared bot or skill, as its public page shows it",
      description:
        "No session: the link is the whole access, though only a signed-in person reads its texts whole (`preview`). 404 for a link that is wrong, revoked, or whose workspace is closed.",
      request: { params: ShareParams },
      responses: returns.ok(SharedMarketplaceItem),
    }),
    async (c) => {
      const ip = requestLimitIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES);
      if (!(await deps.adapters.rateLimiter.consume(`marketplace-share:${ip}`, SHARED_ITEM_PER_IP)).allowed) {
        throw new TooManyError("Too many requests");
      }
      const item = await sharedMarketplaceItem(shareDeps, c.req.valid("param").shareId);
      if (!item) throw new NotFoundError("This link no longer works", "marketplace.share_gone");
      return c.json(await forReader(c.req.raw.headers, item), 200);
    },
  );

  // The public Marketplace (doug-0114 addendum 2026-12-10): what every workspace's Marketplace offers to all.
  // Someone not signed in reads only the start of an item's texts (doug-0114 addendum 2026-12-11).
  const forReader = async <T extends Parameters<typeof previewOf>[0]>(headers: Headers, item: T): Promise<T> =>
    (await sessionUser(deps.auth, headers)) ? item : previewOf(item);

  // The grid is for people signed in (addendum 2026-12-11); an item's page stays open.
  app.use("/marketplace-public", requireSession(deps.auth));

  const publicAllowed = async (headers: Headers) => {
    const ip = requestLimitIp(headers, deps.config.TRUSTED_PROXIES);
    if (!(await deps.adapters.rateLimiter.consume(`marketplace-public:${ip}`, SHARED_ITEM_PER_IP)).allowed) {
      throw new TooManyError("Too many requests");
    }
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/marketplace-public",
      tags,
      summary: "The Marketplace's grid: every bot and skill offered to all",
      description: "Signed in. Built-in items, this server's public listings and the feed's listed items.",
      security,
      request: { query: PublicLocale },
      responses: returns.object({ items: z.array(PublicMarketplaceCard) }),
    }),
    async (c) => {
      await publicAllowed(c.req.raw.headers);
      return c.json(await publicMarketplaceCatalog(db, c.req.valid("query").locale), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/marketplace-public/{itemId}",
      tags,
      summary: "One public Marketplace item, as its page shows it",
      description:
        "No session, though only a signed-in person reads its texts whole (`preview`). 404 for an id no public item has.",
      request: { params: z.object({ itemId: z.string().regex(PUBLIC_ITEM_ID) }), query: PublicLocale },
      responses: returns.ok(PublicMarketplaceItem),
    }),
    async (c) => {
      await publicAllowed(c.req.raw.headers);
      const item = await publicMarketplaceItem(db, c.req.valid("param").itemId, c.req.valid("query").locale);
      if (!item) throw new NotFoundError("This item isn't in the Marketplace", "marketplace.item_gone");
      return c.json(await forReader(c.req.raw.headers, item), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/marketplace-share/{shareId}/report",
      tags,
      summary: "Report what a shared link shows",
      description:
        "No session. A link on the Marketplace feed's site goes to its operator, who can take it down; one of this server's own goes to its workspace's audit log.",
      request: { params: ShareParams },
      responses: returns.done,
    }),
    async (c) => {
      const ip = requestLimitIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES);
      if (!(await deps.adapters.rateLimiter.consume(`marketplace-share-report:${ip}`, SHARE_REPORTS_PER_IP)).allowed) {
        throw new TooManyError("Too many requests");
      }
      if (!(await reportSharedItem(shareDeps, c.req.valid("param").shareId))) {
        throw new NotFoundError("This link no longer works", "marketplace.share_gone");
      }
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/marketplace/listings/{listingId}/share",
    {
      summary: "Give a workspace listing its public link, or return the one it has",
      description:
        "Its publisher or an agent manager. Anyone with the link sees the listing and can add it to a workspace of theirs.",
      params: ListingParams,
      responses: returns.ok(MarketplaceShare),
    },
    async (c, { orgId, listingId }, userId) =>
      c.json(shareOf(await shareMarketplaceListing(shareDeps, userId, orgId, listingId)), 200),
  );

  workspace.delete(
    "/marketplace/listings/{listingId}/share",
    {
      summary: "End a listing's public link",
      params: ListingParams,
      responses: returns.done,
    },
    async (c, { orgId, listingId }, userId) => {
      await unshareMarketplaceListing(shareDeps, userId, orgId, listingId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/marketplace/share",
    {
      summary: "Share a bot or a skill by link, publishing it inside the workspace first when needed",
      description:
        "The newest listing of it the person may change gets the link, published again first when the bot or skill changed since; with none, it is published with `org` visibility. Publishing's checks hold.",
      body: body(z.union([z.object({ agentId: scalar.uuid }), z.object({ skillId: scalar.uuid })])),
      responses: returns.ok(MarketplaceShare),
    },
    async (c, { orgId }, userId) =>
      c.json(shareOf(await shareMarketplaceSource(shareDeps, userId, orgId, c.req.valid("json"))), 200),
  );

  workspace.post(
    "/marketplace/shared/{shareId}/import",
    {
      summary: "Add a shared bot or skill to this workspace",
      description:
        "The Marketplace's own import, reaching the listing through its link. A skill goes to the agents named.",
      params: OrgParams.extend({ shareId: z.string().regex(SHARE_ID_PATTERN) }),
      body: objectBody({
        handle: z.string().trim().min(1).max(40).optional(),
        agentIds: z.array(scalar.uuid).max(200).optional(),
        locale: z.string().max(20).optional(),
      }),
      responses: returns.created(
        z
          .object({
            kind: z.enum(["bot", "skill"]),
            agentId: scalar.nullableUuid,
            skillId: scalar.nullableUuid,
            renamedHandle: scalar.boolean,
          })
          .openapi("ImportSharedMarketplaceItemResponse"),
        "Added",
      ),
    },
    async (c, { orgId, shareId }, userId) => {
      const added = await importSharedMarketplaceItem(
        marketplaceDeps(),
        userId,
        orgId,
        shareId,
        c.req.valid("json"),
        feedSource,
      );
      return c.json(
        added.kind === "bot"
          ? {
              kind: "bot" as const,
              agentId: added.result.agent.id,
              skillId: null,
              renamedHandle: added.result.renamedHandle,
            }
          : { kind: "skill" as const, agentId: null, skillId: added.result.skill.id, renamedHandle: false },
        201,
      );
    },
  );

  return app;
}
