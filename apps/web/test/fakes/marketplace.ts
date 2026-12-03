/**
 * Test fake: the Marketplace (docs/adr/doug-0114-marketplace-bots-skills.md), the same shapes as the server's
 * `…/marketplace*` routes. Bots become agents of the fake workspace, skills rows of its skills fake, so every other
 * screen sees them. Writes are logged (`log`), reads are not. A listing is removed by its uuid alone, as the server's
 * route takes it.
 */
import {
  type Agent,
  type ApiClient,
  ApiError,
  MARKETPLACE_CATEGORIES,
  type MarketplaceBotPublishPreview,
  type MarketplaceBotView,
  type MarketplaceCatalogView,
  type MarketplaceEditableAgent,
  type MarketplaceImportedSkill,
  type MarketplaceListingSummary,
  type MarketplacePermissions,
  type MarketplaceSkillView,
  type PublishMarketplaceBotInput,
  type PublishMarketplaceSkillInput,
  type SkillDetail,
} from "@dougbot/client";
import { matchesWords } from "@dougbot/ui";
import { clone, type MockContext } from "./context";

/** What the catalog holds of an item before this workspace's own state is added to it. */
type BotSeed = Omit<MarketplaceBotView, "installed" | "installedAgentId">;
type SkillSeed = Omit<MarketplaceSkillView, "installed" | "installedSkillId" | "assignedAgentIds" | "usedByBots">;

export interface FakeMarketplace {
  client: ApiClient["marketplace"];
  bots: BotSeed[];
  skills: SkillSeed[];
  /** Optional custom preview payloads per agentId for publish tests. */
  botPreviews?: Record<string, Partial<MarketplaceBotPublishPreview>>;
  /** In place of what the person's roles give. */
  permissions?: MarketplacePermissions;
  /** Each call waits for this first (a slow network). */
  hold?: Promise<void>;
  /** The next write fails with this. */
  failNext?: Error;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const skillSeed = (slug: string, name: string, category: string, description: string): SkillSeed => ({
  id: `builtin-skill-${slug}`,
  slug,
  name,
  summary: description,
  description,
  body: `# ${name}\n\n1. Leia o pedido.\n2. Entregue com exemplos.`,
  category,
  tags: [category, "pronto"],
  authorName: "DougBot",
  source: "builtin",
  visibility: "curated",
  installCount: 0,
  canDelete: false,
  createdAt: null,
});

const bundled = (s: SkillSeed) => ({ slug: s.slug, name: s.name, description: s.description, body: s.body });

function seeds() {
  const copy = skillSeed(
    "copywriting-conversao",
    "Copywriting de conversão",
    "marketing",
    "Escreve páginas que vendem.",
  );
  const calendar = skillSeed("calendario-editorial", "Calendário editorial", "marketing", "Planeja as pautas do mês.");
  const outbound = skillSeed(
    "prospeccao-outbound",
    "Prospecção outbound",
    "sales",
    "Abre conversas com novos clientes.",
  );
  const care = skillSeed("atendimento-empatia", "Atendimento com empatia", "support", "Responde clientes com cuidado.");
  const bot = (
    slug: string,
    name: string,
    role: string,
    category: string,
    summary: string,
    skills: SkillSeed[],
    color: string,
  ): BotSeed => ({
    id: `builtin-bot-${slug}`,
    slug,
    name,
    handle: slug,
    role,
    summary,
    description: summary,
    category,
    tags: [category, "time"],
    appearance: { color, eyes: "happy", accessory: "none" },
    instructions: `Você é ${name}.\n\n- Confirme o público antes de começar.`,
    knowledge: [
      { kind: "rule", title: "Uma ação por peça", content: "Cada peça leva a uma ação só.", pinned: true },
      { kind: "fact", title: "Ritmo da semana", content: "Segunda é dia de planejar." },
    ],
    skills: skills.map(bundled),
    authorName: "DougBot",
    source: "builtin",
    visibility: "curated",
    installCount: 3,
    canDelete: false,
    createdAt: null,
  });
  return {
    bots: [
      bot(
        "maia",
        "Maia",
        "Estrategista de conteúdo",
        "marketing",
        "Planeja e escreve campanhas.",
        [copy, calendar],
        "rose",
      ),
      bot("vitor", "Vitor", "Vendedor consultivo", "sales", "Abre conversas e faz propostas.", [outbound], "sky"),
      bot("bia", "Bia", "Atendimento ao cliente", "support", "Responde clientes com clareza.", [care], "lime"),
    ],
    skills: [copy, calendar, outbound, care],
  };
}

export function createFakeMarketplace(
  ctx: MockContext,
  log: (method: string, ...args: unknown[]) => void,
  agents: () => Agent[],
  library: ApiClient["skills"],
): FakeMarketplace {
  const { bots, skills } = seeds();
  /** The agent each bot became here, by item. */
  const made = new Map<string, string>();
  const enter = async () => {
    await fake.hold;
    const error = fake.failNext;
    fake.failNext = undefined;
    if (error) throw error;
  };
  const permissions = async (orgId: string): Promise<MarketplacePermissions> => {
    if (fake.permissions) return fake.permissions;
    const keys: readonly string[] =
      (await ctx.lookup.me())?.organizations.find((o) => o.id === orgId)?.permissions ?? [];
    const manages = keys.includes("manage_agents");
    return { canImportBots: keys.includes("create_agents"), canInstallTeamSkills: manages, canPublish: true };
  };
  const refused = () => new ApiError(403, "forbidden", "Forbidden");
  const gone = () => new ApiError(404, "not_found", "Not found");
  const enabledOf = async (orgId: string, agentId: string) =>
    (await library.forAgent(orgId, agentId)).filter((s) => s.enabled);
  const enable = async (orgId: string, agentId: string, skillId: string) => {
    const now = await library.forAgent(orgId, agentId);
    await library.setForAgent(
      orgId,
      agentId,
      now.map((s) => ({ skillId: s.id, enabled: s.enabled || s.id === skillId })),
    );
  };
  const importedSkill = (s: SkillDetail): MarketplaceImportedSkill => ({
    id: s.id,
    name: s.name,
    description: s.description,
    body: s.body,
    version: s.version,
    ownerUserId: s.ownerUserId ?? null,
    defaultForNewAgents: s.defaultForNewAgents,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  });
  /** The workspace's skill of that slug (the server names an installed skill by its slug), made when it has none. */
  const install = async (
    orgId: string,
    item: { slug: string; description: string; body: string },
    personal: boolean,
    defaultForNewAgents = false,
  ) => {
    const found = (await library.list(orgId)).find((s) => s.name === item.slug);
    if (found) return { skill: await library.get(orgId, found.id), created: false };
    const skill = await library.create(orgId, {
      name: item.slug,
      description: item.description,
      body: item.body,
      personal,
      defaultForNewAgents,
    });
    return { skill, created: true };
  };
  const editable = async (orgId: string): Promise<MarketplaceEditableAgent[]> =>
    Promise.all(
      agents().map(async (a) => {
        const enabled = await enabledOf(orgId, a.id);
        return {
          id: a.id,
          name: a.name,
          handle: a.handle,
          role: a.role,
          appearance: (a.appearance as MarketplaceEditableAgent["appearance"]) ?? null,
          photo: a.photo ?? null,
          isRightHand: a.builtin === "right_hand",
          enabledSkillIds: enabled.map((s) => s.id),
          enabledSkillSlugs: enabled.map((s) => s.name),
        };
      }),
    );
  const summaryOf = (item: BotSeed | SkillSeed, kind: "bot" | "skill"): MarketplaceListingSummary => ({
    id: item.id.replace("listing-", ""),
    itemId: item.id,
    kind,
    slug: item.slug,
    name: item.name,
    summary: item.summary,
    description: item.description,
    category: item.category,
    tags: item.tags,
    visibility: item.visibility === "public" ? "public" : "org",
    authorName: item.authorName,
    installCount: item.installCount,
    createdAt: item.createdAt ?? "",
  });
  /** What a listing takes from its publisher, whichever kind it is. */
  const listed = (
    input: PublishMarketplaceBotInput | PublishMarketplaceSkillInput,
    from: { name: string; summary: string },
  ) => {
    const summary = input.summary || from.summary;
    return {
      id: `listing-${crypto.randomUUID()}`,
      name: input.name || from.name,
      summary,
      description: input.description || summary,
      category: input.category ?? "productivity",
      tags: input.tags ?? [],
      authorName: input.authorName ?? "Walter",
      source: "listing" as const,
      visibility: input.visibility ?? ("org" as const),
      installCount: 0,
      canDelete: true,
      createdAt: ctx.now().toISOString(),
    };
  };
  const client: ApiClient["marketplace"] = {
    catalog: async (orgId, query = {}) => {
      await fake.hold;
      const team = await editable(orgId);
      const own = await library.list(orgId);
      const kept = (item: BotSeed | SkillSeed) =>
        (!query.category || query.category === "all" || item.category === query.category) &&
        (!query.q || matchesWords(`${item.name} ${item.summary} ${item.tags.join(" ")}`, query.q));
      const view: MarketplaceCatalogView = {
        categories: [...MARKETPLACE_CATEGORIES],
        bots:
          query.kind === "skill"
            ? []
            : fake.bots.filter(kept).map((b) => {
                const agentId = made.get(b.id) ?? null;
                return { ...b, installed: agentId !== null, installedAgentId: agentId };
              }),
        skills:
          query.kind === "bot"
            ? []
            : fake.skills.filter(kept).map((s) => {
                const found = own.find((x) => x.name === s.slug);
                return {
                  ...s,
                  installed: Boolean(found),
                  installedSkillId: found?.id ?? null,
                  assignedAgentIds: team.filter((a) => a.enabledSkillSlugs.includes(s.slug)).map((a) => a.id),
                  usedByBots: fake.bots
                    .filter((b) => b.skills.some((x) => x.slug === s.slug))
                    .map((b) => ({ id: b.id, name: b.name, handle: b.handle })),
                };
              }),
        editableAgents: team,
        permissions: await permissions(orgId),
      };
      return clone(view);
    },
    importBot: async (orgId, itemId, input = {}) => {
      log("marketplace.importBot", orgId, itemId, input);
      await enter();
      const may = await permissions(orgId);
      if (!may.canImportBots) throw refused();
      const bot = fake.bots.find((b) => b.id === itemId);
      if (!bot) throw gone();
      const wanted = input.handle ?? bot.handle;
      const taken = new Set(agents().map((a) => a.handle));
      let handle = wanted;
      for (let n = 2; taken.has(handle); n++) handle = `${wanted}-${n}`;
      const agent: Agent = {
        id: crypto.randomUUID(),
        name: input.name ?? bot.name,
        handle,
        role: bot.role,
        instructions: bot.instructions,
        model: "auto",
        ownerUserId: (await ctx.lookup.me())?.user.id ?? null,
        hasCredential: true,
        createdAt: ctx.now().toISOString(),
        ...(bot.appearance ? { appearance: bot.appearance as Agent["appearance"] } : {}),
      };
      agents().push(agent);
      made.set(bot.id, agent.id);
      bot.installCount += 1;
      const brought: MarketplaceImportedSkill[] = [];
      for (const s of input.includeSkills === false ? [] : bot.skills) {
        const { skill } = await install(orgId, s, !may.canInstallTeamSkills);
        await enable(orgId, agent.id, skill.id);
        brought.push(importedSkill(skill));
      }
      return clone({
        agent: {
          id: agent.id,
          name: agent.name,
          handle,
          role: agent.role,
          instructions: agent.instructions,
          model: agent.model,
          ownerUserId: agent.ownerUserId,
          appearance: bot.appearance,
          photo: null,
          createdAt: agent.createdAt,
        },
        skills: brought,
        knowledgeCount: input.includeKnowledge === false ? 0 : bot.knowledge.length,
        renamedHandle: handle !== wanted,
        installId: crypto.randomUUID(),
      });
    },
    importSkill: async (orgId, itemId, input = {}) => {
      log("marketplace.importSkill", orgId, itemId, input);
      await enter();
      const item = fake.skills.find((s) => s.id === itemId);
      if (!item) throw gone();
      const may = await permissions(orgId);
      const { skill, created } = await install(
        orgId,
        item,
        input.personal ?? !may.canInstallTeamSkills,
        may.canInstallTeamSkills && input.defaultForNewAgents,
      );
      const assignedAgentIds: string[] = [];
      const alreadyAssignedAgentIds: string[] = [];
      for (const agentId of input.agentIds ?? []) {
        if ((await enabledOf(orgId, agentId)).some((s) => s.id === skill.id)) alreadyAssignedAgentIds.push(agentId);
        else {
          await enable(orgId, agentId, skill.id);
          assignedAgentIds.push(agentId);
        }
      }
      item.installCount += 1;
      return clone({
        skill: importedSkill(skill),
        assignedAgentIds,
        alreadyAssignedAgentIds,
        created,
        installId: crypto.randomUUID(),
      });
    },
    previewBotPublish: async (orgId, agentId) => {
      await fake.hold;
      const agent = agents().find((a) => a.id === agentId);
      if (!agent) throw gone();
      if (agent.seesDetails === false) throw refused();
      const brought = await Promise.all((await enabledOf(orgId, agent.id)).map((s) => library.get(orgId, s.id)));
      const teamSkills = brought
        .filter((s) => !s.ownerUserId && !s.house)
        .map((s) => ({ slug: s.name, name: s.name, description: s.description, body: s.body }));
      const base: MarketplaceBotPublishPreview = {
        agentId: agent.id,
        name: agent.name,
        handle: agent.handle,
        role: agent.role,
        instructions: agent.instructions,
        knowledge: [],
        skills: teamSkills,
        skippedPrivateMemories: 0,
        skippedSecretItems: 0,
        skippedSkills: brought.length - teamSkills.length,
        ...fake.botPreviews?.[agent.id],
      };
      return clone(base);
    },
    publishBot: async (orgId, input) => {
      log("marketplace.publishBot", orgId, input);
      await enter();
      const agent = agents().find((a) => a.id === input.agentId);
      if (!agent) throw gone();
      const brought = await Promise.all((await enabledOf(orgId, agent.id)).map((s) => library.get(orgId, s.id)));
      const bot: BotSeed = {
        ...listed(input, { name: agent.name, summary: agent.role }),
        slug: agent.handle,
        handle: agent.handle,
        role: agent.role,
        appearance: null,
        instructions: agent.instructions,
        knowledge: [],
        skills: brought.map((s) => ({ slug: s.name, name: s.name, description: s.description, body: s.body })),
      };
      fake.bots.push(bot);
      return clone(summaryOf(bot, "bot"));
    },
    publishSkill: async (orgId, input) => {
      log("marketplace.publishSkill", orgId, input);
      await enter();
      const source = await library.get(orgId, input.skillId);
      const skill: SkillSeed = {
        ...listed(input, { name: source.name, summary: source.description }),
        slug: source.name,
        body: source.body,
      };
      fake.skills.push(skill);
      return clone(summaryOf(skill, "skill"));
    },
    deleteListing: async (orgId, listingId) => {
      log("marketplace.deleteListing", orgId, listingId);
      await enter();
      if (!UUID.test(listingId)) throw new ApiError(400, "validation_failed", "Invalid uuid");
      const id = `listing-${listingId}`;
      if (![...fake.bots, ...fake.skills].some((x) => x.id === id)) throw gone();
      fake.bots = fake.bots.filter((b) => b.id !== id);
      fake.skills = fake.skills.filter((s) => s.id !== id);
    },
  };
  const fake: FakeMarketplace = { client, bots, skills };
  return fake;
}
