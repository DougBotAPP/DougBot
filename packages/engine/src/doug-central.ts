import type { PortalItem, PortalProvider, PubSub } from "@dougbot/adapters";
import { and, type Database, desc, type Executor, eq, inArray, isNull, lte, rowsOf, schema, sql } from "@dougbot/db";
import { assignDougColors, type DougColor, isDougColor } from "@dougbot/ui/brand/doug-colors";
import {
  type CentralInitiative,
  compareDougCentralDecisions,
  type DougCentralDecision,
  type DougCentralOverview,
  type DougCentralPrefsView,
  type DougCentralRisk,
  type DougCentralWorkspace,
  inDougCentral,
  shouldOfferDougCentral,
} from "@dougbot/ui/doug-central";
import { approvalActionTitle } from "./approval-action-title";
import { portalColumnOf } from "./approval-portal";
import { portalClientNaming } from "./approval-portal-clients";
import { portalOf } from "./approval-portal-source";
import { type ApprovalView, listApprovals, listPendingApprovalsByOrgs } from "./approvals";
import { ACCESS_COLUMNS, canTalkTo, editsAgent, managesAgent, seesAgentDetails, speakerOf } from "./audience";
import { listProposals } from "./context/proposals";
import { sha256 } from "./crypto";
import { lastDmMessageSql, personAgentDmKeySql } from "./dms";
import { type DougCentralPrefs, dougCentralPrefsOf } from "./doug-central-prefs";
import { cutMarked } from "./format";
import { readableWords } from "./message-preview";
import { notificationCountsByOrg } from "./notifications";
import { can, listMemberships, type Membership } from "./organizations";
import { activeInitiatives, activeInitiativesByOrgs } from "./proactivity";
import { RIGHT_HAND } from "./right-hand";
import { type CardLang, cardLang } from "./sector-cards/words";
import { closedRefusal, readRefusal, workRefusal, workspaceStatus } from "./standing";

/**
 * Doug Central (docs/adr/doug-0212-doug-central.md): one person's command center over every workspace they are in,
 * reached only through each workspace's Doug (the right hand, ADR 0137). Each workspace is read on its own, with the
 * person's own permissions there, and nothing of one workspace ever reaches another's Doug.
 */

const { agents, channels, channelMembers, contextProposals, organizationMembers, organizations, users } = schema;

export type {
  DougCentralAction,
  DougCentralDecision,
  DougCentralDecisionKind,
  DougCentralDoug,
  DougCentralLastMessage,
  DougCentralOverview,
  DougCentralRisk,
  DougCentralStanding,
  DougCentralWorkspace,
} from "@dougbot/ui/doug-central";
export { workspaceStatus as standingOf };

/** This server always says the person's follow-ups; the apps may be reading an older one. */
type DougCentralFollowed = DougCentralWorkspace & { initiatives: CentralInitiative[] };

export interface DougCentralDeps {
  db: Database;
  pubsub?: PubSub;
  /** Each workspace's approval portal (`portalOf`, ADR doug-0214); null or absent: none. */
  portal?: PortalProvider | null;
  now?: () => Date;
  /** Workspaces the apps don't list for this person (the bug reports' desk, `hidesBugDesk`). */
  hidden?: (membership: Membership) => boolean;
  /** How long one workspace's own reads may take before it shows as unavailable. */
  timeoutMs?: number;
}

/** Read only this workspace (an audio chapter), its color still given among all the person's workspaces. */
export interface DougCentralOnly {
  only?: string;
}

export const LAST_MESSAGE_CHARS = 280;
export const DETAIL_CHARS = 400;
export const DECISIONS_MAX = 200;
const APPROVALS_PER_WORKSPACE = 50;
export const DOUG_CENTRAL_TIMEOUT_MS = 4000;
const ACTIVE_RUN_STATUSES = ["queued", "running", "waiting_approval", "waiting_input"] as const;

/** The person's choices and their language (one row). Null once the account is gone. */
export async function dougCentralPerson(db: Executor, userId: string) {
  const [row] = await db
    .select({ dougCentral: users.dougCentral, locale: users.locale })
    .from(users)
    .where(eq(users.id, userId));
  return row ?? null;
}

/** The language Doug Central's own words take for this person (`cardLang` of their locale). */
export async function dougCentralLang(db: Executor, userId: string): Promise<CardLang> {
  return cardLang((await dougCentralPerson(db, userId))?.locale);
}

/** Merged in the database, so a choice made on another device in the meantime stays. */
export async function saveDougCentralPrefs(
  db: Executor,
  userId: string,
  patch: Partial<DougCentralPrefs>,
): Promise<DougCentralPrefs> {
  const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => typeof v === "boolean"));
  const [row] = await db
    .update(users)
    .set({ dougCentral: sql`${users.dougCentral} || ${JSON.stringify(clean)}::jsonb` })
    .where(eq(users.id, userId))
    .returning({ dougCentral: users.dougCentral });
  return dougCentralPrefsOf(row?.dougCentral);
}

/**
 * The person's color for one workspace's Doug (`chatPrefs.dougColor`), or none (null: back to the default). Null when
 * they are not a member there.
 */
export async function setDougCentralColor(
  db: Executor,
  userId: string,
  orgId: string,
  color: DougColor | null,
): Promise<{ color: DougColor | null } | null> {
  if (color !== null && !isDougColor(color)) return null;
  const m = organizationMembers;
  const next =
    color === null
      ? sql`${m.chatPrefs} - 'dougColor'`
      : sql`${m.chatPrefs} || ${JSON.stringify({ dougColor: color })}::jsonb`;
  const rows = await db
    .update(m)
    .set({ chatPrefs: next })
    .where(and(eq(m.orgId, orgId), eq(m.userId, userId)))
    .returning({ orgId: m.orgId });
  return rows[0] ? { color } : null;
}

/** The workspaces Doug Central shows for this person, in the order they joined them (their colors follow it). */
export async function dougCentralMemberships(deps: Pick<DougCentralDeps, "db" | "hidden">, userId: string) {
  return (await listMemberships(deps.db, userId, "joined")).filter((m) => !deps.hidden?.(m));
}

/** Whether the app offers Doug Central to someone with these memberships (`shouldOfferDougCentral`). */
export function offersDougCentral(prefs: DougCentralPrefs, memberships: readonly Pick<Membership, "standing">[]) {
  const open = memberships.filter((m) => !closedRefusal(m.standing)).length;
  return shouldOfferDougCentral(prefs, open);
}

/** `GET /me`'s Doug Central: the stored choices and whether to offer it now (the memberships the apps list). */
export function dougCentralView(
  stored: unknown,
  memberships: readonly Pick<Membership, "standing">[],
): DougCentralPrefsView {
  const prefs = dougCentralPrefsOf(stored);
  return { ...prefs, shouldOffer: offersDougCentral(prefs, memberships) };
}

/** One promise, or its failure once `ms` passed: a slow workspace never holds the others. */
export function withinTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("doug_central.timeout")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const iso = (d: Date | string) => (d instanceof Date ? d : new Date(d)).toISOString();
const clip = (text: string | null | undefined, max: number) => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t ? cutMarked(t, max) : null;
};

/** The Portal's post a decision is about: its client and its id, both kept whole. */
export const portalTargetId = (item: Pick<PortalItem, "client" | "id">) =>
  `${encodeURIComponent(item.client)}/${encodeURIComponent(item.id)}`;

export function portalTargetOf(targetId: string): { client: string; id: string } | null {
  const [client, id, ...rest] = targetId.split("/");
  if (!client || !id || rest.length) return null;
  try {
    return { client: decodeURIComponent(client), id: decodeURIComponent(id) };
  } catch {
    return null;
  }
}

/** Tools whose yes can't be taken back or that speak for the team outside: their approvals read as high risk. */
const HIGH_RISK_TOOL = /(merge|deploy|rollback|delete|remove|publish|purchase|pay|transfer|send|post_)/i;

export function approvalRisk(a: Pick<ApprovalView, "tool" | "email" | "post" | "editableDraft">): DougCentralRisk {
  return a.email || a.post || a.editableDraft || HIGH_RISK_TOOL.test(a.tool) ? "high" : "medium";
}

type ProposalRow = Awaited<ReturnType<typeof listProposals>>[number];

const PROPOSAL_TITLES: Record<CardLang, Record<ProposalRow["target"], (agent: string) => string>> = {
  pt: {
    agent_instructions: (a) => `Mudar as instruções de ${a}`,
    memory: () => "Revisar correção de memória",
    org_context: () => "Mudar o contexto do workspace",
    agent_role: (a) => `Mudar a função de ${a}`,
    agent_access: (a) => `Mudar o que ${a} pode usar`,
    skill: (a) => `Mudar uma habilidade de ${a}`,
    agent_settings: (a) => `Mudar os ajustes de ${a}`,
  },
  en: {
    agent_instructions: (a) => `Change ${a}'s instructions`,
    memory: () => "Review memory correction",
    org_context: () => "Change the workspace's context",
    agent_role: (a) => `Change ${a}'s role`,
    agent_access: (a) => `Change what ${a} can use`,
    skill: (a) => `Change a skill of ${a}`,
    agent_settings: (a) => `Change ${a}'s settings`,
  },
};

export function proposalTitle(p: Pick<ProposalRow, "target" | "routine">, agentName: string | null, lang: CardLang) {
  if (p.routine?.name)
    return lang === "pt" ? `Criar a rotina «${p.routine.name}»` : `Make the routine «${p.routine.name}»`;
  return PROPOSAL_TITLES[lang][p.target](agentName ?? (lang === "pt" ? "um agente" : "an agent"));
}

const PORTAL_TITLE = { pt: "Ajuste pedido pelo cliente", en: "Change requested by the client" } as const;

function assembleDecisions(
  orgId: string,
  mine: readonly ApprovalView[],
  theirs: readonly ProposalRow[],
  portal: readonly PortalItem[],
  agentOf: (id: string | null | undefined) => { id: string; name: string } | null,
  lang: CardLang,
  now: Date,
): DougCentralDecision[] {
  const out: DougCentralDecision[] = [];
  for (const a of mine) {
    out.push({
      key: `approval:${a.id}`,
      kind: "approval",
      targetId: a.id,
      orgId,
      title: clip(approvalActionTitle(a, lang), 200) ?? a.title,
      detail: clip(a.why ?? a.detail, DETAIL_CHARS),
      outside: false,
      agent: agentOf(a.agentId),
      client: null,
      createdAt: a.createdAt,
      dueAt: a.expiresAt,
      risk: approvalRisk(a),
      // Never "Aprovar sempre" (ADR 0173): a standing yes is given only on the card, where its scope is shown.
      actions: ["approve", "adjust", "refuse", "delegate"],
      review: Boolean(a.email || a.post || a.editableDraft),
      open: {
        place: "conversation",
        channelId: a.channelId,
        threadId: a.threadId,
        messageId: a.messageId,
        link: null,
      },
    });
  }
  for (const p of theirs) {
    const agent = agentOf(p.agentId) ?? agentOf(p.proposedByAgentId);
    out.push({
      key: `proposal:${p.id}`,
      kind: "proposal",
      targetId: p.id,
      orgId,
      title: proposalTitle(p, agent?.name ?? null, lang),
      detail: clip(p.rationale, DETAIL_CHARS),
      outside: false,
      agent: agentOf(p.proposedByAgentId) ?? agent,
      client: null,
      createdAt: iso(p.createdAt),
      dueAt: null,
      risk: p.target === "agent_access" || p.target === "agent_settings" ? "medium" : "low",
      actions: p.target === "memory" ? [] : ["approve", "refuse", "delegate"],
      review: p.target === "memory",
      open: { place: "proposals", channelId: null, threadId: null, messageId: null, link: null },
    });
  }
  for (const item of portal) {
    out.push({
      key: `portal:${portalTargetId(item)}`,
      kind: "portal",
      targetId: portalTargetId(item),
      orgId,
      title: clip(item.title, 200) ?? PORTAL_TITLE[lang],
      detail: clip(item.lastNote?.text, DETAIL_CHARS),
      outside: Boolean(item.lastNote?.text),
      agent: null,
      client: item.client,
      createdAt: iso(item.lastNote?.at ?? item.updatedAt ?? item.createdAt ?? now),
      dueAt: item.scheduledFor,
      risk: "medium",
      // The team answers a client's change on the Portal's own card: here it is only handed to the Doug.
      actions: ["delegate"],
      review: false,
      open: { place: "portal", channelId: null, threadId: null, messageId: null, link: item.link },
    });
  }
  return out.sort(compareDougCentralDecisions);
}

/**
 * One workspace's decisions that wait on this person, read with their own permissions there: approvals they may
 * decide, proposals they may decide, and (only in the workspace the Portal belongs to) posts a client asked to change.
 */
export async function workspaceDecisions(
  deps: Pick<DougCentralDeps, "db" | "portal" | "now">,
  userId: string,
  membership: Membership,
  lang: CardLang,
): Promise<DougCentralDecision[]> {
  const { db } = deps;
  const orgId = membership.orgId;
  if (!can(membership, "read")) return [];
  const now = deps.now?.() ?? new Date();
  const [approvals, proposals, portal] = await Promise.all([
    listApprovals(db, userId, orgId, { status: "pending", limit: APPROVALS_PER_WORKSPACE }),
    listProposals(db, userId, orgId, { status: "pending" }),
    portalAdjusting(deps, orgId),
  ]);
  const mine = approvals.filter((a) => a.canDecide && a.status === "pending" && new Date(a.expiresAt) > now);
  const theirs = proposals.filter((p) => p.canDecide && p.status === "pending");
  const agentIds = [
    ...new Set([
      ...mine.map((a) => a.agentId),
      ...theirs.flatMap((p) => [p.proposedByAgentId, p.agentId].filter((x): x is string => !!x)),
    ]),
  ];
  const names = new Map(
    agentIds.length
      ? (
          await db
            .select({ id: agents.id, name: agents.name })
            .from(agents)
            .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds)))
        ).map((a) => [a.id, a.name])
      : [],
  );
  const agentOf = (id: string | null | undefined) => (id && names.has(id) ? { id, name: names.get(id) ?? "" } : null);
  return assembleDecisions(orgId, mine, theirs, portal, agentOf, lang, now);
}

const SIMPLE_PROPOSAL_TARGETS = new Set(["org_context", "agent_instructions", "agent_role"]);

/**
 * Batched pending decidable proposals across workspaces, skipping workspaces with zero pending rows and resolving
 * common targets (`org_context`, `agent_instructions`, `agent_role`) in batch while delegating complex targets
 * (`memory`, `agent_settings`, `skill`, `agent_access`, or restricted `itemIds`) to `listProposals`.
 */
async function decidableProposalsByOrgs(
  db: Database,
  userId: string,
  memberships: readonly Membership[],
): Promise<Map<string, ProposalRow[]>> {
  const out = new Map<string, ProposalRow[]>();
  const orgIds = memberships.map((m) => m.orgId);
  if (orgIds.length === 0) return out;
  const byOrg = new Map(memberships.map((m) => [m.orgId, m]));
  const ranked = db
    .select({
      id: contextProposals.id,
      rn: sql<number>`row_number() over (partition by ${contextProposals.orgId} order by ${contextProposals.createdAt} desc)`.as(
        "rn",
      ),
    })
    .from(contextProposals)
    .where(and(inArray(contextProposals.orgId, orgIds), eq(contextProposals.status, "pending")))
    .as("ranked");
  const joined = await db
    .select({ row: contextProposals })
    .from(contextProposals)
    .innerJoin(ranked, and(eq(ranked.id, contextProposals.id), lte(ranked.rn, 200)))
    .orderBy(desc(contextProposals.createdAt));
  if (joined.length === 0) return out;
  const rowsByOrg = new Map<string, (typeof contextProposals.$inferSelect)[]>();
  for (const { row } of joined) {
    const list = rowsByOrg.get(row.orgId);
    if (list) list.push(row);
    else rowsByOrg.set(row.orgId, [row]);
  }
  const simpleOrgs: string[] = [];
  const complexOrgs: string[] = [];
  for (const [orgId, rows] of rowsByOrg) {
    const m = byOrg.get(orgId);
    if (!m) continue;
    const isSimple = rows.every(
      (r) => SIMPLE_PROPOSAL_TARGETS.has(r.target) && (r.itemIds.length === 0 || can(m, "review_memory")),
    );
    if (isSimple) simpleOrgs.push(orgId);
    else complexOrgs.push(orgId);
  }
  const simpleOrgContextIds = simpleOrgs.filter((orgId) =>
    rowsByOrg.get(orgId)?.some((r) => r.target === "org_context"),
  );
  const simpleAgentIds = [
    ...new Set(
      simpleOrgs.flatMap((orgId) => (rowsByOrg.get(orgId) ?? []).flatMap((r) => (r.agentId ? [r.agentId] : []))),
    ),
  ];
  const [orgRows, agentRows, complexResults] = await Promise.all([
    simpleOrgContextIds.length
      ? db
          .select({ id: organizations.id, context: organizations.context })
          .from(organizations)
          .where(inArray(organizations.id, simpleOrgContextIds))
      : Promise.resolve([]),
    simpleAgentIds.length
      ? db
          .select({
            id: agents.id,
            orgId: agents.orgId,
            instructions: agents.instructions,
            role: agents.role,
            archivedAt: agents.archivedAt,
            ...ACCESS_COLUMNS,
          })
          .from(agents)
          .where(and(inArray(agents.id, simpleAgentIds), isNull(agents.deletedAt)))
      : Promise.resolve([]),
    Promise.all(
      complexOrgs.map(async (orgId) => {
        const list = await listProposals(db, userId, orgId, { status: "pending" });
        return [orgId, list.filter((p) => p.canDecide && p.status === "pending")] as const;
      }),
    ),
  ]);
  const orgContextById = new Map(orgRows.map((o) => [o.id, o.context]));
  const agentById = new Map(agentRows.map((a) => [`${a.orgId}:${a.id}`, a]));
  for (const orgId of simpleOrgs) {
    const m = byOrg.get(orgId);
    if (!m) continue;
    const kept: ProposalRow[] = [];
    for (const r of rowsByOrg.get(orgId) ?? []) {
      if (r.target === "org_context") {
        if (!can(m, "configure")) continue;
        const ctx = orgContextById.get(orgId);
        if (ctx !== undefined && sha256(ctx) !== r.baseHash) continue;
        kept.push({ ...r, canDecide: true } as ProposalRow);
        continue;
      }
      const agent = r.agentId ? (agentById.get(`${orgId}:${r.agentId}`) ?? null) : null;
      if (r.agentId && (!agent || !seesAgentDetails(agent, userId, m))) continue;
      if (agent?.archivedAt) continue;
      const currentText = r.target === "agent_instructions" ? agent?.instructions : agent?.role;
      if (currentText !== undefined && sha256(currentText) !== r.baseHash) continue;
      const decidable =
        r.target === "agent_instructions"
          ? can(m, "review_memory") || (!!agent && editsAgent(agent, userId, m))
          : !agent
            ? can(m, "manage_agents")
            : managesAgent(agent, userId, m) || editsAgent(agent, userId, m);
      if (decidable) kept.push({ ...r, canDecide: true } as ProposalRow);
    }
    if (kept.length > 0) out.set(orgId, kept);
  }
  for (const [orgId, list] of complexResults) {
    if (list.length > 0) out.set(orgId, list);
  }
  return out;
}

/**
 * The Portal's posts a client asked to change in this workspace (`portalOf`, ADR doug-0214), without the clients that
 * workspace hid: each workspace reads only its own portal.
 */
async function portalAdjusting(deps: Pick<DougCentralDeps, "db" | "portal">, orgId: string): Promise<PortalItem[]> {
  const portal = await portalOf(deps.db, deps.portal, orgId);
  if (!portal) return [];
  const [items, naming] = await Promise.all([portal.items(), portalClientNaming(deps.db, orgId)]);
  return items.filter((i) => portalColumnOf(i) === "adjusting" && !naming.hidden.has(i.client));
}

/** A readable workspace can have no Doug yet, or a Doug without a conversation.
 * Only a main DM that still lists both participants can supply a preview or a working indicator. */
async function workspacePulse(db: Database, userId: string, orgIds: string[]) {
  type Pulse = {
    orgId: string;
    id: string | null;
    name: string | null;
    handle: string | null;
    ownerUserId: string | null;
    dmChannelId: string | null;
    messageId: string | null;
    body: string | null;
    meta: Record<string, unknown> | null;
    createdAt: Date | string | null;
    fromDoug: boolean | null;
    working: number;
    open: number;
    dougWorking: boolean;
  };
  if (!orgIds.length) return new Map<string, Pulse>();
  const statuses = sql`${`{${ACTIVE_RUN_STATUSES.join(",")}}`}::agent_run_status[]`;
  const rows = rowsOf<Pulse>(
    await db.execute(sql`select o.id as "orgId", a.id, a.name, a.handle, a.owner_user_id as "ownerUserId",
        c.id as "dmChannelId", lm.id as "messageId", lm.body, lm.meta,
        lm.created_at as "createdAt", lm.author_agent_id = a.id as "fromDoug",
        runs.working, runs.open, runs.doug as "dougWorking"
      from unnest(${`{${orgIds.join(",")}}`}::uuid[]) as o(id)
      left join ${agents} a on a.org_id = o.id and a.builtin = ${RIGHT_HAND}
        and a.archived_at is null and a.deleted_at is null
      left join ${channels} c on c.org_id = o.id and c.kind = 'dm' and c.archived_at is null and c.deleted_at is null
        and c.dm_key = ${personAgentDmKeySql(userId, sql`a.id`)}
        and exists (select 1 from ${channelMembers} cm where cm.org_id = o.id and cm.channel_id = c.id and cm.user_id = ${userId})
        and exists (select 1 from ${channelMembers} cm where cm.org_id = o.id and cm.channel_id = c.id and cm.agent_id = a.id)
      left join lateral (${lastDmMessageSql(sql`o.id`, sql`c.id`)}) lm on true
      cross join lateral (
        select count(*) filter (where r.status = 'running')::int as working,
          count(*)::int as open,
          count(*) filter (where r.status = 'running' and r.channel_id = c.id) > 0 as doug
        from ${schema.agentRuns} r
        where r.org_id = o.id and r.status = any(${statuses})
      ) runs`),
  );
  return new Map(rows.map((r) => [r.orgId, r]));
}

/**
 * Pulse and triage (docs/adr/doug-0212-doug-central.md §2–3): every workspace the person is in with its Doug, what is
 * going on there and what waits on them, read workspace by workspace with their own permissions. A workspace whose
 * read fails or is slow shows as `unavailable`; the others are unaffected.
 */
export async function getDougCentralOverview(
  deps: DougCentralDeps,
  userId: string,
  options: DougCentralOnly & {
    skipInitiatives?: boolean;
    /** Prefetched memberships and person row so callers like `getDougCentralBriefing` avoid duplicate reads. */
    prefetched?: {
      memberships?: Membership[];
      person?: { dougCentral: unknown; locale: string | null } | null;
    };
  } = {},
): Promise<DougCentralOverview & { workspaces: DougCentralFollowed[] }> {
  const { db } = deps;
  const now = deps.now?.() ?? new Date();
  const [all, person] = await Promise.all([
    options.prefetched?.memberships
      ? Promise.resolve(options.prefetched.memberships)
      : dougCentralMemberships(deps, userId),
    options.prefetched && "person" in options.prefetched
      ? Promise.resolve(options.prefetched.person ?? null)
      : dougCentralPerson(db, userId),
  ]);
  const prefs = dougCentralPrefsOf(person?.dougCentral);
  const lang = cardLang(person?.locale);
  const colors = assignDougColors(all.map((m) => ({ orgId: m.orgId, chosen: m.chatPrefs?.dougColor })));
  const memberships = options.only ? all.filter((m) => m.orgId === options.only) : all;
  // A suspended workspace is not read at all (`readRefusal`); one being deleted or on hold is read but not acted on.
  const readable = memberships.filter((m) => !readRefusal(m.standing) && can(m, "read"));
  const active = memberships.filter((m) => !workRefusal(m.standing) && can(m, "read"));
  const activeOrgIds = active.map((m) => m.orgId);
  const timeoutMs = deps.timeoutMs ?? DOUG_CENTRAL_TIMEOUT_MS;
  const [counts, pulse, approvalsByOrg, proposalsByOrg, initiativesByOrg, portalByOrg] = await Promise.all([
    notificationCountsByOrg({ db, pubsub: deps.pubsub, now: deps.now }, userId, readable).catch(() => []),
    workspacePulse(
      db,
      userId,
      readable.map((m) => m.orgId),
    ),
    active.length
      ? withinTime(
          listPendingApprovalsByOrgs(db, userId, active, { limitPerOrg: APPROVALS_PER_WORKSPACE }),
          timeoutMs,
        ).catch(() => null)
      : Promise.resolve(new Map<string, ApprovalView[]>()),
    active.length
      ? withinTime(decidableProposalsByOrgs(db, userId, active), timeoutMs).catch(() => null)
      : Promise.resolve(new Map<string, ProposalRow[]>()),
    options.skipInitiatives || activeOrgIds.length === 0
      ? Promise.resolve(new Map<string, CentralInitiative[]>())
      : withinTime(activeInitiativesByOrgs(db, activeOrgIds, userId, now), timeoutMs)
          .then(
            (map) =>
              new Map(
                [...map.entries()].map(([orgId, items]) => [
                  orgId,
                  items.map(({ source: _, ...item }) => item).filter(inDougCentral),
                ]),
              ),
          )
          .catch(() => null),
    deps.portal && active.length
      ? Promise.all(
          active.map(
            async (m) =>
              [m.orgId, await withinTime(portalAdjusting(deps, m.orgId), timeoutMs).catch(() => null)] as const,
          ),
        ).then((entries) => new Map(entries))
      : Promise.resolve(new Map<string, PortalItem[] | null>()),
  ]);
  const countOf = new Map(counts.map((c) => [c.orgId, c]));
  // Fall back to per-workspace reads only if a batched DB read failed/timed out, preserving per-workspace isolation.
  let decided: { orgId: string; ok: boolean; list: DougCentralDecision[]; initiatives: CentralInitiative[] }[];
  if (approvalsByOrg !== null && proposalsByOrg !== null && initiativesByOrg !== null) {
    const keptApprovals = new Map<string, ApprovalView[]>();
    const agentIds = new Set<string>();
    const agentOrgIds = new Set<string>();
    for (const m of active) {
      const portal = deps.portal ? portalByOrg.get(m.orgId) : [];
      if (portal === null) continue;
      const mine = (approvalsByOrg.get(m.orgId) ?? []).filter(
        (a) => a.canDecide && a.status === "pending" && new Date(a.expiresAt) > now,
      );
      const theirs = proposalsByOrg.get(m.orgId) ?? [];
      keptApprovals.set(m.orgId, mine);
      for (const a of mine) {
        agentIds.add(a.agentId);
        agentOrgIds.add(m.orgId);
      }
      for (const p of theirs) {
        if (p.proposedByAgentId) {
          agentIds.add(p.proposedByAgentId);
          agentOrgIds.add(m.orgId);
        }
        if (p.agentId) {
          agentIds.add(p.agentId);
          agentOrgIds.add(m.orgId);
        }
      }
    }
    const agentNames = new Map<string, string>(
      agentIds.size
        ? (
            await db
              .select({ orgId: agents.orgId, id: agents.id, name: agents.name })
              .from(agents)
              .where(and(inArray(agents.orgId, [...agentOrgIds]), inArray(agents.id, [...agentIds])))
          ).map((a) => [`${a.orgId}:${a.id}`, a.name])
        : [],
    );
    decided = memberships.map((m) => {
      const orgId = m.orgId;
      if (workRefusal(m.standing) || !can(m, "read")) return { orgId, ok: true, list: [], initiatives: [] };
      const portal = deps.portal ? (portalByOrg.get(orgId) ?? null) : [];
      const initiatives = initiativesByOrg.get(orgId) ?? [];
      if (portal === null) return { orgId, ok: false, list: [], initiatives };
      const agentOf = (id: string | null | undefined) => {
        const key = id ? `${orgId}:${id}` : "";
        return id && agentNames.has(key) ? { id, name: agentNames.get(key) ?? "" } : null;
      };
      const list = assembleDecisions(
        orgId,
        keptApprovals.get(orgId) ?? [],
        proposalsByOrg.get(orgId) ?? [],
        portal,
        agentOf,
        lang,
        now,
      );
      return { orgId, ok: true, list, initiatives };
    });
  } else {
    decided = await Promise.all(
      memberships.map(async (m) => {
        const orgId = m.orgId;
        if (workRefusal(m.standing) || !can(m, "read")) return { orgId, ok: true, list: [], initiatives: [] };
        // These personal reminders never enter delegation, command routing or the spoken briefing.
        const [list, initiatives] = await Promise.all([
          withinTime(workspaceDecisions(deps, userId, m, lang), timeoutMs).catch(() => null),
          options.skipInitiatives
            ? []
            : withinTime(activeInitiatives(db, orgId, userId, now), timeoutMs)
                .then((items) => items.map(({ source: _, ...item }) => item).filter(inDougCentral))
                .catch(() => null),
        ]);
        return { orgId, ok: list !== null && initiatives !== null, list: list ?? [], initiatives: initiatives ?? [] };
      }),
    );
  }
  const decisionsOf = new Map(decided.map((d) => [d.orgId, d]));
  const workspaces: DougCentralFollowed[] = memberships.map((m) => {
    const readableHere = !readRefusal(m.standing);
    const row = pulse.get(m.orgId);
    const doug =
      row?.id && row.name !== null && row.handle !== null
        ? { agentId: row.id, name: row.name, handle: row.handle, dmChannelId: row.dmChannelId }
        : null;
    const c = countOf.get(m.orgId);
    const d = decisionsOf.get(m.orgId);
    const color = colors.get(m.orgId) ?? { color: "green" as DougColor, chosen: false };
    const talks =
      !workRefusal(m.standing) &&
      !!row?.id &&
      can(m, "post") &&
      canTalkTo({ ownerUserId: row.ownerUserId }, userId, speakerOf(m));
    return {
      orgId: m.orgId,
      name: m.orgName,
      logo: m.orgLogo ?? null,
      color: color.color,
      colorChosen: color.chosen,
      standing: workspaceStatus(m.standing),
      state: d?.ok === false ? "unavailable" : "ok",
      canTalk: talks,
      doug,
      activity: { working: row?.working ?? 0, open: row?.open ?? 0, dougWorking: row?.dougWorking ?? false },
      decisions: d?.list.length ?? 0,
      initiatives: d?.initiatives ?? [],
      unread: readableHere ? (c?.unread ?? 0) : 0,
      waiting: readableHere ? (c?.waiting ?? 0) : 0,
      lastMessage:
        row?.messageId && row.createdAt
          ? {
              id: row.messageId,
              text: clip(readableWords(row.body ?? "", row.meta), LAST_MESSAGE_CHARS) ?? "",
              at: new Date(row.createdAt).toISOString(),
              fromDoug: row.fromDoug === true,
            }
          : null,
    };
  });
  const decisions = decided
    .flatMap((d) => d.list)
    .sort(compareDougCentralDecisions)
    .slice(0, DECISIONS_MAX);
  return {
    workspaces,
    decisions,
    prefs: { ...prefs, shouldOffer: offersDougCentral(prefs, all) },
    generatedAt: now.toISOString(),
  };
}
