import type { PubSub } from "@dougbot/adapters";
import { and, asc, type Database, type Executor, eq, isNull, schema, sql } from "@dougbot/db";
import type { AppLocale } from "@dougbot/i18n/locale";
import { serverText } from "@dougbot/i18n/server";
import { freeHandle } from "./agents";
import { type AiStatusDeps, orgHasAi } from "./ai-status";
import type { AgentAppearance } from "./appearance";
import { addChannelMember } from "./channels";
import type { ContextDeps } from "./context/summaries";
import { DOUG_RIGHT_HAND, dougAgents, dougKey } from "./doug-team";
import { dougChannelKeys, dougTeamOf, dougTeamParams, type RoutineReads, useDougTeam } from "./doug-team/create";
import { BUSINESSES, type Business, dougPicksFor } from "./doug-team/picks";
import { dougTeamTextsLoaded, dougTeamTrouble, dougTextsState } from "./doug-team/texts";
import { ConflictError } from "./errors";
import { publishMessageCreated } from "./events";
import { firstName } from "./format";
import { getMessage, insertMessage, messageView } from "./messages";
import { requirePermission } from "./organizations";
import { enqueue, enqueueMany } from "./outbox";
import { personLocale } from "./requester";
import { billingHold, closedRefusal, orgStanding, TEAM_HELLO_JOB } from "./standing";
import {
  checkTeam,
  createTeam,
  postTeamCard,
  rightHandDm,
  type TeamDeps,
  type TeamParams,
  type TemplateContext,
  templateContext,
} from "./team-proposals";
import { isPersonalWorkspace } from "./workspace-mode";

/**
 * "See team templates" (ADR 0137 §10): the business types, each the Doug team made with the agents that business needs
 * (`dougPicksFor`, docs/adr/doug-0051-team-by-business.md), its words in `@dougbot/i18n` (`teamTemplates.*`, every
 * language). A server without the Doug team's texts (a self-hosted one, docs/adr/doug-0063-protected-house-material.md
 * §5) makes each business a small team of agents kept in code instead (`BUSINESS_TEAMS`), so no card it shows fails.
 * "Create the team" makes it at once, as the right hand's team card in its created state.
 */
export const BUSINESS_TEMPLATES = BUSINESSES;
/**
 * A personal workspace's templates (ADR 0159): areas of one person's life, each a few agents that work in their DM with
 * the person, so they make no channel.
 */
export const PERSONAL_TEMPLATES = ["life", "health", "studies", "home", "travel", "freelance"] as const;
/** Every template: either list can be used in either mode, the mode only picks the one the gallery shows. */
export const TEAM_TEMPLATES = [...BUSINESS_TEMPLATES, ...PERSONAL_TEMPLATES] as const;
export type TeamTemplateId = (typeof TEAM_TEMPLATES)[number];
type PersonalTemplateId = (typeof PERSONAL_TEMPLATES)[number];
const isPersonalTemplate = (id: TeamTemplateId): id is PersonalTemplateId =>
  (PERSONAL_TEMPLATES as readonly string[]).includes(id);

type BusinessMember = "iara" | "caio" | "ada" | "lia" | "theo" | "nina" | "otto" | "bia";
type PersonalMember = "clara" | "duda" | "leo" | "mel" | "gabi" | "lu" | "rosa" | "vic" | "rui";
type Member = BusinessMember | PersonalMember;
type SkillKey = "voice" | "dunning" | "answers" | "proposal" | "schedule" | "review";

/**
 * Each agent of the templates kept in code: its fixed name and look, its routine's schedule (cron, read as a rule; a
 * personal template's, ADR 0159, on one person's clock) and, for a business one, its skill.
 */
const MEMBERS: Record<Member, { name: string; look: AgentAppearance; cron: string; skill?: SkillKey }> = {
  iara: {
    name: "Iara",
    look: { color: "rose", eyes: "happy", accessory: "flower" },
    cron: "0 9 * * *",
    skill: "voice",
  },
  caio: {
    name: "Caio",
    look: { color: "amber", eyes: "round", accessory: "hat" },
    cron: "0 8 * * 1",
    skill: "dunning",
  },
  ada: {
    name: "Ada",
    look: { color: "green", eyes: "wide", accessory: "headphones" },
    cron: "0 9 * * *",
    skill: "review",
  },
  lia: { name: "Lia", look: { color: "violet", eyes: "dots", accessory: "bow" }, cron: "0 10 * * 1", skill: "voice" },
  theo: {
    name: "Theo",
    look: { color: "indigo", eyes: "round", accessory: "cap" },
    cron: "0 17 * * *",
    skill: "proposal",
  },
  nina: {
    name: "Nina",
    look: { color: "sky", eyes: "happy", accessory: "scarf" },
    cron: "0 18 * * *",
    skill: "schedule",
  },
  otto: { name: "Otto", look: { color: "graphite", eyes: "sleepy", accessory: "beanie" }, cron: "0 8 * * *" },
  bia: {
    name: "Bia",
    look: { color: "teal", eyes: "dots", accessory: "headset" },
    cron: "0 16 * * 5",
    skill: "answers",
  },
  clara: {
    name: "Clara",
    look: { color: "violet", eyes: "happy", accessory: "bow" },
    // Every morning, before the day starts.
    cron: "0 7 * * *",
  },
  duda: {
    name: "Duda",
    look: { color: "green", eyes: "round", accessory: "cap" },
    // On the 5th of each month, when most bills come.
    cron: "0 9 5 * *",
  },
  leo: {
    name: "Léo",
    look: { color: "amber", eyes: "wide", accessory: "headphones" },
    // Monday, Wednesday and Friday, early.
    cron: "0 6 * * 1,3,5",
  },
  mel: {
    name: "Mel",
    look: { color: "rose", eyes: "dots", accessory: "scarf" },
    // Sunday morning, before the week's shopping.
    cron: "0 10 * * 0",
  },
  gabi: {
    name: "Gabi",
    look: { color: "indigo", eyes: "wide", accessory: "antenna" },
    // Weekday evenings.
    cron: "0 19 * * 1-5",
  },
  lu: {
    name: "Lu",
    look: { color: "violet", eyes: "sleepy", accessory: "beanie" },
    cron: "0 18 * * 0",
  },
  rosa: {
    name: "Rosa",
    look: { color: "teal", eyes: "happy", accessory: "flower" },
    // Saturday morning.
    cron: "0 9 * * 6",
  },
  vic: {
    name: "Vic",
    look: { color: "sky", eyes: "dots", accessory: "hat" },
    cron: "0 8 * * 1",
  },
  rui: {
    name: "Rui",
    look: { color: "graphite", eyes: "round", accessory: "headset" },
    // Every weekday morning.
    cron: "0 9 * * 1-5",
  },
};

/** Each business's team on a server without the Doug team's texts. */
const BUSINESS_TEAMS: Record<Business, BusinessMember[]> = {
  agency: ["lia", "theo", "iara"],
  store: ["iara", "otto", "lia"],
  clinic: ["nina", "caio", "iara"],
  software: ["iara", "caio", "ada"],
  support: ["iara", "bia"],
  services: ["nina", "theo", "caio"],
  realestate: ["lia", "nina", "theo"],
  infoproduct: ["lia", "theo", "bia"],
  creator: ["lia", "nina"],
};

const TEAMS: Record<PersonalTemplateId, PersonalMember[]> = {
  life: ["clara", "duda"],
  health: ["leo", "mel"],
  studies: ["gabi", "lu"],
  home: ["rosa", "duda"],
  travel: ["vic", "clara"],
  freelance: ["rui", "duda", "clara"],
};

/** Every team kept in code, for the order its agents greet in. */
const ALL_TEAMS: Member[][] = [...Object.values(BUSINESS_TEAMS), ...Object.values(TEAMS)];

/** A template as the gallery shows it: its words in one language, and the team as its card would propose it. */
export interface TeamTemplateView {
  id: TeamTemplateId;
  name: string;
  sub: string;
  description: string;
  team: TeamParams;
  /**
   * A business's team kept in code, on a server that should make it of the Doug team and can't for now
   * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): shown as what it is, never as that team.
   */
  basic?: boolean;
}

/** The agents of the business templates: the only ones with a channel each. */
const CHANNEL_MEMBERS = [...new Set(Object.values(BUSINESS_TEAMS).flat())];

const channelKey = (m: Member) => `teamTemplates.channels.${m}`;
const basicChannelKeys = CHANNEL_MEMBERS.map(channelKey);

/**
 * The tool's input for a template kept in code, in `locale`, with a free handle for each agent (`clara-2` when Clara is
 * taken) and, for a business one, a usable channel name (`vendas-2` when #vendas is a private channel this person isn't
 * in). A personal template's agents get no channel: each lives in its DM with the person (ADR 0159).
 */
function templateInput(id: TeamTemplateId, locale: AppLocale, { org, taken, channel }: TemplateContext) {
  const t = (key: string, vars: Record<string, string> = {}) => serverText(locale, key, { org, ...vars });
  const personal = isPersonalTemplate(id);
  const members: Member[] = isPersonalTemplate(id) ? TEAMS[id] : BUSINESS_TEAMS[id];
  const handles = new Map(members.map((m) => [m, taken.has(m) ? freeHandle(m, taken) : m]));
  const skillKeys = [...new Set(members.flatMap((m) => MEMBERS[m].skill ?? []))].slice(0, 2);
  return {
    lead: t(personal ? "teamTemplates.leadPersonal" : "teamTemplates.lead"),
    agents: members.map((m) => {
      const routine = t(`teamTemplates.agents.${m}.routine`);
      return {
        name: MEMBERS[m].name,
        handle: handles.get(m) ?? m,
        role: t(`teamTemplates.agents.${m}.role`),
        line: t(`teamTemplates.agents.${m}.line`),
        look: MEMBERS[m].look,
        channel: personal ? "" : channel(channelKey(m)),
        routines: [
          {
            schedule: MEMBERS[m].cron,
            title: routine,
            prompt: routine,
          },
        ],
        first_task: t(`teamTemplates.agents.${m}.task`),
      };
    }),
    skills: skillKeys.map((k) => ({
      title: t(`teamTemplates.skills.${k}.name`),
      line: t(`teamTemplates.skills.${k}.line`),
      agents: members.filter((m) => MEMBERS[m].skill === k).map((m) => handles.get(m) ?? m),
    })),
    approvals: t(personal ? "teamTemplates.approvalsPersonal" : "teamTemplates.approvals"),
    // The right hand's weekly check reports on a team's work: one person's agents don't need it (ADR 0159).
    weekly_check: !personal,
    template: id,
  };
}

/**
 * The gallery (`GET …/team-templates`), for who may create agents, read in the person's language and time zone: a
 * personal workspace's templates there (ADR 0159), the business ones anywhere else.
 *
 * The Doug team is not one of them (docs/adr/doug-0030-time-doug.md): it outgrew the team card's limits and needs a
 * screen of its own, so a gallery that doesn't know it keeps working as before. `dougTemplateView` gives it apart,
 * only to an app that asks (`?with=doug`).
 */
export async function listTeamTemplates(
  deps: { db: Database; context?: ContextDeps },
  userId: string,
  orgId: string,
  preferred?: string | null,
): Promise<TeamTemplateView[]> {
  await requirePermission(deps.db, userId, orgId, "create_agents");
  const [locale, personal] = await Promise.all([
    personLocale(deps.db, userId, preferred),
    isPersonalWorkspace(deps.db, orgId),
  ]);
  // Read only: no card goes anywhere yet.
  const place = { orgId, channelId: "", personId: userId };
  const words = (id: TeamTemplateId) => ({
    id,
    name: serverText(locale, `teamTemplates.${id}.name`),
    sub: serverText(locale, `teamTemplates.${id}.sub`),
    description: serverText(locale, `teamTemplates.${id}.desc`),
  });
  // Record availability before awaiting anything else. A card shown as basic must open as basic.
  const doug = !personal && dougTeamTextsLoaded();
  const standingIn = !personal && !doug && dougTeamTrouble() !== null;
  const gallery = await templateContext(
    deps.db,
    orgId,
    userId,
    locale,
    personal ? [] : doug ? dougChannelKeys : basicChannelKeys,
    personal,
  );
  const reads: RoutineReads = new Map();
  return Promise.all(
    (personal ? PERSONAL_TEMPLATES : BUSINESS_TEMPLATES).map(async (id) => {
      const team =
        doug && !isPersonalTemplate(id)
          ? await dougTeamParams(deps, place, dougPicksFor(id), locale, false, reads, gallery)
          : await checkTeam(deps, place, templateInput(id, locale, gallery), locale, gallery);
      return {
        ...words(id),
        ...(!personal && !doug ? { sub: team.agents.map((a) => a.role).join(" · ") } : {}),
        team,
        ...(standingIn ? { basic: true } : {}),
      };
    }),
  );
}

/**
 * "Create the team" from a template (`POST …/team-templates/{id}/use`, ADR 0155 §6): the template's team, made at once
 * as the right hand's card in the person's DM with it, which then reads created with Undo. No model call and no
 * question after, so it works on a billing hold too. A step that fails leaves the card open with its reason, as
 * `createTeam` does for any team card.
 */
export async function useTeamTemplate(
  deps: TeamDeps & { context?: ContextDeps },
  userId: string,
  orgId: string,
  id: TeamTemplateId,
  preferred?: string | null,
  options: { basic?: boolean | undefined } = {},
) {
  // A business is the Doug team with that business's agents (docs/adr/doug-0051-team-by-business.md), where the
  // server has its texts; else the team kept in code. Who tapped a card marked basic gets the team it showed, even if
  // the texts opened since it was read.
  if (!isPersonalTemplate(id) && !options.basic && dougTeamTextsLoaded())
    return useDougTeam(deps, userId, orgId, { handles: dougPicksFor(id), locale: preferred });
  await requirePermission(deps.db, userId, orgId, "create_agents");
  // While the Doug team is on its way, the one kept in code is made only for who asked for it as such
  // (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): never in its place without a word.
  if (!isPersonalTemplate(id) && !options.basic && dougTextsState()?.state === "waiting")
    throw new ConflictError(
      "The Doug team hasn't arrived on this server yet. Try again in a moment, or choose a basic team.",
      "doug_team.away",
    );
  const [locale, { lodi, dm }] = await Promise.all([
    personLocale(deps.db, userId, preferred),
    rightHandDm(deps.db, orgId, userId),
  ]);
  const context = await templateContext(deps.db, orgId, userId, locale, isPersonalTemplate(id) ? [] : basicChannelKeys);
  const params = await checkTeam(
    deps,
    { orgId, channelId: dm.id, personId: userId },
    templateInput(id, locale, context),
    locale,
    context,
  );
  const place = { orgId, channelId: dm.id, threadId: null, agentId: lodi.id, runId: null, hop: 0 };
  // The conversation hears of the card once it is made (or failed), so no device shows it open for a moment.
  const card = await postTeamCard(deps, place, params, userId, undefined, false);
  let made: Awaited<ReturnType<typeof createTeam>>;
  try {
    made = await createTeam(deps, userId, orgId, card.id);
  } finally {
    const now = await getMessage(deps.db, orgId, card.id);
    if (deps.pubsub && now) await publishMessageCreated(deps.pubsub, messageView(now));
  }
  // With no plan to wait for, the team can work now: it says hi (on a hold, once the first plan starts).
  if (made.card.state === "created" && (await billingHold(deps.db, orgId)) === null)
    await enqueue(deps.db, {
      orgId,
      kind: TEAM_HELLO_JOB,
      payload: { how: "created", userId },
      dedupeKey: `${TEAM_HELLO_JOB}:${orgId}`,
    });
  return { channelId: dm.id, messageId: card.id, state: made.card.state, error: made.card.error ?? null };
}

/* ---------- The team's hello (ADR 0162) ---------- */

/** Between two lines in #general: one after the other, as people type. */
export const HELLO_GAP_MS = 1100;

/** The Doug team's greeters in a hello's payload (`useDougTeam`): each agent with its template's handle. */
const dougGreeters = (v: unknown) =>
  (Array.isArray(v) ? v : []).flatMap((d) => {
    const o = (d ?? {}) as Record<string, unknown>;
    return typeof o.agentId === "string" && typeof o.key === "string" ? [{ agentId: o.agentId, key: o.key }] : [];
  });

/** The Doug team's agents as recorded on the workspace, in the template's order (the right hand greets apart). */
function dougGreetersOf(team: { agents: Record<string, string> } | null) {
  if (!team) return [];
  return dougAgents().flatMap((t) => {
    const agentId = team.agents[t.handle];
    return agentId && t.handle !== DOUG_RIGHT_HAND ? [{ agentId, key: t.handle }] : [];
  });
}

/** The template agent an agent is, by its handle (`iara-2` is Iara's), or null for any other. */
const memberOf = (handle: string): Member | null => {
  const m = handle.replace(/-\d+$/, "");
  return Object.hasOwn(MEMBERS, m) ? (m as Member) : null;
};

/**
 * `TEAM_HELLO_JOB` (ADR 0162): the team says hi in #general, one line each, with no model call, once the team can work
 * (the first plan started, or a template team was made where no plan is waited for). Its first job lines the
 * greeters up, the right hand first, then each template agent in the order it was made, `HELLO_GAP_MS` apart; a custom
 * agent says nothing. Each greeter's job: a template agent joins #general answering only when called (`autoReply`
 * off), the right hand speaks there from no channel as always, then its line, marked `meta.greeting`, starting no run
 * and notifying nobody, in the language of whoever paid or made the team. The computer clause only while the
 * workspace's computer is still on its way. The plan brings no AI: while nothing here thinks, the right hand's line
 * asks for one instead of starting the work (the bar under the lines connects it).
 */
export async function sayTeamHello(
  deps: { db: Database; pubsub?: PubSub; workspaceComputer?: unknown } & Partial<
    Pick<AiStatusDeps, "gateway" | "machines">
  >,
  orgId: string,
  payload: Record<string, unknown>,
) {
  const { agents, channelMembers, channels, machineProvisioning, messages, organizationMembers, users } = schema;
  // Suspended, or deleted before its lines went out: nothing to greet.
  if (closedRefusal(await orgStanding(deps.db, orgId))) return;
  // A personal workspace's #general is out of sight while the person is alone in it (ADR 0159), and its template
  // agents have no hello lines: its agents live in their DMs with the person.
  if (await isPersonalWorkspace(deps.db, orgId)) return;
  const how = payload.how === "paid" ? "paid" : "created";
  const [general] = await deps.db
    .select({ id: channels.id, creator: channels.createdByUserId })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.name, "general"), isNull(channels.archivedAt)));
  if (!general) return;
  if (typeof payload.agentId !== "string") {
    // Paid: in the language of whoever made the workspace (#general's creator) while they own it, else an owner's.
    let userId = typeof payload.userId === "string" ? payload.userId : undefined;
    if (userId === undefined) {
      const owners = await deps.db
        .select({ userId: organizationMembers.userId })
        .from(organizationMembers)
        .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.role, "owner")));
      userId = (owners.find((o) => o.userId === general.creator) ?? owners[0])?.userId;
    }
    if (!userId) return;
    const rows = await deps.db
      .select({
        id: agents.id,
        handle: agents.handle,
        builtin: agents.builtin,
        createdAt: sql<string>`${agents.createdAt}::text`,
      })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt)))
      .orderBy(asc(agents.createdAt), asc(agents.id));
    // The Doug team names its agents (docs/adr/doug-0030-time-doug.md): the job's list when it was just made, else the workspace's record of
    // it (the hello after the first plan), so ROSA never reads as another template's Rosa.
    const named = dougGreeters(payload.doug);
    const recorded = named.length > 0 ? named : dougGreetersOf(await dougTeamOf(deps.db, orgId));
    const available = new Set(rows.filter((a) => !a.builtin).map((a) => a.id));
    const greeters: { id: string; doug?: string }[] = rows.filter((a) => a.builtin === "right_hand");
    for (const { agentId, key } of recorded) if (available.delete(agentId)) greeters.push({ id: agentId, doug: key });

    // Keep SQL order and the full timestamp. JS Dates merge teams made microseconds apart.
    const groups = new Map<string, Map<Member, string[]>>();
    for (const a of rows) {
      const member = available.has(a.id) && memberOf(a.handle);
      if (!member) continue;
      const group = groups.get(a.createdAt) ?? new Map<Member, string[]>();
      groups.set(a.createdAt, group);
      const ids = group.get(member) ?? [];
      ids.push(a.id);
      group.set(member, ids);
    }
    for (const group of groups.values()) {
      const members = [...group.keys()];
      const order = ALL_TEAMS.find((team) => members.every((m) => team.includes(m))) ?? members;
      for (const m of order) for (const id of group.get(m) ?? []) greeters.push({ id });
    }
    const now = Date.now();
    await enqueueMany(
      deps.db,
      greeters.map((a, i) => ({
        orgId,
        kind: TEAM_HELLO_JOB,
        payload: { agentId: a.id, userId, how, ...(a.doug ? { doug: a.doug } : {}) },
        dedupeKey: `${TEAM_HELLO_JOB}:${orgId}:${a.id}`,
        runAt: new Date(now + i * HELLO_GAP_MS),
      })),
    );
    return;
  }
  const agentId = payload.agentId;
  const userId = String(payload.userId);
  const active = and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.archivedAt));
  const [agent] = await deps.db.select({ handle: agents.handle, builtin: agents.builtin }).from(agents).where(active);
  const doug = agent && !agent.builtin && typeof payload.doug === "string" ? payload.doug : null;
  const member = agent && !agent.builtin && !doug ? memberOf(agent.handle) : null;
  if (!agent || (!agent.builtin && !member && !doug)) return;
  const greetings = (db: Executor) =>
    db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.channelId, general.id),
          eq(messages.authorAgentId, agentId),
          sql`${messages.meta}->>'greeting' = 'true'`,
        ),
      )
      .limit(1);
  if ((await greetings(deps.db)).length) return;
  // A seat someone already gave it in #general keeps its own auto-reply.
  const [seated] =
    member || doug
      ? await deps.db
          .select({ agentId: channelMembers.agentId })
          .from(channelMembers)
          .where(and(eq(channelMembers.channelId, general.id), eq(channelMembers.agentId, agentId)))
          .limit(1)
      : [];
  if ((member || doug) && !seated)
    await addChannelMember(
      deps.db,
      userId,
      orgId,
      general.id,
      { agentId, autoReply: false },
      { pubsub: deps.pubsub, keepExisting: true },
    );
  const [[person], [computer], locale] = await Promise.all([
    deps.db.select({ name: users.name }).from(users).where(eq(users.id, userId)),
    deps.db
      .select({ state: machineProvisioning.state })
      .from(machineProvisioning)
      .where(eq(machineProvisioning.orgId, orgId)),
    personLocale(deps.db, userId),
  ]);
  const lodiWord =
    how !== "paid" ? "created" : deps.workspaceComputer && computer?.state !== "ready" ? "starting" : "ready";
  const thinks =
    member !== null ||
    doug !== null ||
    !deps.gateway ||
    (await orgHasAi({ db: deps.db, gateway: deps.gateway, machines: deps.machines }, orgId));
  const body = doug
    ? serverText(locale, `dougTeam.agents.${dougKey(doug)}.hello`, { first: firstName(person?.name ?? "") })
    : member
      ? serverText(locale, `teamTemplates.agents.${member}.hello`, { first: firstName(person?.name ?? "") })
      : serverText(locale, `teamTemplates.hello.${thinks ? "lodi" : "lodiNoAi"}.${lodiWord}`);
  // Two workers can hold successive leases. Recheck after acquiring the agent lock, in a new statement.
  const message = await deps.db.transaction(async (tx) => {
    const [live] = await tx.select({ id: agents.id }).from(agents).where(active).for("update");
    if (!live || (await greetings(tx)).length) return;
    return insertMessage(tx, {
      orgId,
      channelId: general.id,
      author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
      body,
      meta: { greeting: true },
    });
  });
  if (message && deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(message));
}
