import type { PortalItem, PortalProvider, PubSub } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { assignDougColors, type DougColor, isDougColor } from "@dougbot/ui/brand/doug-colors";
import {
  type CentralInitiative,
  compareDougCentralDecisions,
  type DougCentralDecisionKind,
  type DougCentralRisk,
  inDougCentral,
  shouldOfferDougCentral,
} from "@dougbot/ui/doug-central";
import { approvalActionTitle } from "./approval-action-title";
import { portalColumnOf } from "./approval-portal";
import { portalClientNaming } from "./approval-portal-clients";
import { portalOf } from "./approval-portal-source";
import { type ApprovalView, listApprovals } from "./approvals";
import { canTalkTo, speakerOf } from "./audience";
import { listProposals } from "./context/proposals";
import { personAgentDmKey } from "./dms";
import { type DougCentralPrefs, dougCentralPrefsOf } from "./doug-central-prefs";
import { cutText } from "./format";
import { readableWords } from "./message-preview";
import { quietNoticeSql, silentAutoWorkSql } from "./notices";
import { notificationCountsByOrg } from "./notifications";
import { can, listMemberships, type Membership } from "./organizations";
import { activeInitiatives } from "./proactivity";
import { RIGHT_HAND } from "./right-hand";
import { type CardLang, cardLang } from "./sector-cards/words";
import { standingIs, type WorkspaceStanding } from "./standing";

/**
 * Doug Central (docs/adr/doug-0212-doug-central.md): one person's command center over every workspace they are in,
 * reached only through each workspace's Doug (the right hand, ADR 0137). Each workspace is read on its own, with the
 * person's own permissions there, and nothing of one workspace ever reaches another's Doug.
 */

const { agents, channels, messages, organizationMembers, users } = schema;

export type { DougCentralDecisionKind, DougCentralRisk } from "@dougbot/ui/doug-central";

/** How a workspace stands for Doug Central: only `active` ones are acted on; `suspended` ones are not even read. */
export type DougCentralStanding = "active" | "hold" | "suspended" | "deleting";

export interface DougCentralDoug {
  agentId: string;
  name: string;
  handle: string;
  /** The person's conversation with it; null until it is first opened (`dispatch` opens it). */
  dmChannelId: string | null;
}

export interface DougCentralLastMessage {
  id: string;
  /** Its words as a list shows them (`readableWords`), at most `LAST_MESSAGE_CHARS`. */
  text: string;
  at: string;
  /** Written by the Doug (else by the person, or the system). */
  fromDoug: boolean;
}

export interface DougCentralWorkspace {
  orgId: string;
  name: string;
  logo: string | null;
  color: DougColor;
  /** The person picked the color (`chatPrefs.dougColor`); else it is the default. */
  colorChosen: boolean;
  standing: DougCentralStanding;
  /** `unavailable`: its read failed or took too long; the rest of Doug Central is unaffected. */
  state: "ok" | "unavailable";
  /** The person may write to its Doug from Doug Central now (an active workspace, `post`, and they may talk to it). */
  canTalk: boolean;
  doug: DougCentralDoug | null;
  activity: {
    /** Runs at work now in the workspace, anyone's (a count, never what). */
    working: number;
    /** Runs not finished (at work, queued or waiting). */
    open: number;
    /** Its Doug is at work in the conversation with this person. */
    dougWorking: boolean;
  };
  /** Decisions waiting on this person there (as `decisions` lists them). */
  decisions: number;
  initiatives: CentralInitiative[];
  unread: number;
  waiting: number;
  lastMessage: DougCentralLastMessage | null;
}

export interface DougCentralDecision {
  /** `${kind}:${targetId}`: unique across one server's answer. */
  key: string;
  kind: DougCentralDecisionKind;
  /** The approval's or proposal's id; for the Portal, the client and the post (`portalTargetId`). */
  targetId: string;
  orgId: string;
  title: string;
  /** Why it is asked or what the client said, at most `DETAIL_CHARS`. */
  detail: string | null;
  /** `detail` is outside text (a client's words on the Portal): the apps show it as such. */
  outside: boolean;
  agent: { id: string; name: string } | null;
  /** The Portal's client. */
  client: string | null;
  createdAt: string;
  /** When it stops waiting (an approval expires) or is due (a post's date); null: no date. */
  dueAt: string | null;
  risk: DougCentralRisk;
  /** What Doug Central can do with it (`decide` and `delegate`); the rest is done where it lives (`open`). */
  actions: DougCentralAction[];
  /** It carries a draft (an email, a post) the person should read before approving: open it first. */
  review: boolean;
  /** Where it lives in its workspace. */
  open: {
    place: "conversation" | "proposals" | "portal";
    channelId: string | null;
    threadId: string | null;
    messageId: string | null;
    link: string | null;
  };
}

export type DougCentralAction = "approve" | "adjust" | "refuse" | "delegate";

export interface DougCentralOverview {
  workspaces: DougCentralWorkspace[];
  /** Every workspace's decisions in one triage (`compareDougCentralDecisions`), at most `DECISIONS_MAX`. */
  decisions: DougCentralDecision[];
  prefs: DougCentralPrefs & { shouldOffer: boolean };
  generatedAt: string;
}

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
async function personRow(db: Executor, userId: string) {
  const [row] = await db
    .select({ dougCentral: users.dougCentral, locale: users.locale })
    .from(users)
    .where(eq(users.id, userId));
  return row ?? null;
}

/** The language Doug Central's own words take for this person (`cardLang` of their locale). */
export async function dougCentralLang(db: Executor, userId: string): Promise<CardLang> {
  return cardLang((await personRow(db, userId))?.locale);
}

export async function dougCentralPrefs(db: Executor, userId: string): Promise<DougCentralPrefs> {
  return dougCentralPrefsOf((await personRow(db, userId))?.dougCentral);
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

export function standingOf(standing: WorkspaceStanding | undefined): DougCentralStanding {
  if (!standing) return "active";
  if (standingIs(standing.state, "suspended")) return "suspended";
  if (standing.deletionDueAt) return "deleting";
  if (standingIs(standing.state, "hold")) return "hold";
  return "active";
}

/** The workspaces Doug Central shows for this person, in the order they joined them (their colors follow it). */
export async function dougCentralMemberships(deps: Pick<DougCentralDeps, "db" | "hidden">, userId: string) {
  const [memberships, joined] = await Promise.all([
    listMemberships(deps.db, userId),
    deps.db
      .select({ orgId: organizationMembers.orgId, at: organizationMembers.createdAt })
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, userId)),
  ]);
  const joinedAt = new Map(joined.map((j) => [j.orgId, j.at.getTime()]));
  return memberships
    .filter((m) => !deps.hidden?.(m))
    .sort(
      (a, b) =>
        (joinedAt.get(a.orgId) ?? 0) - (joinedAt.get(b.orgId) ?? 0) ||
        (a.orgCreatedAt?.getTime() ?? 0) - (b.orgCreatedAt?.getTime() ?? 0) ||
        a.orgId.localeCompare(b.orgId),
    );
}

/** Whether the app offers Doug Central to someone with these memberships (`shouldOfferDougCentral`). */
export function offersDougCentral(prefs: DougCentralPrefs, memberships: readonly Pick<Membership, "standing">[]) {
  const open = memberships.filter((m) => {
    const s = standingOf(m.standing);
    return s === "active" || s === "hold";
  }).length;
  return shouldOfferDougCentral(prefs, open);
}

/** `GET /me`'s Doug Central: the stored choices and whether to offer it now (the memberships the apps list). */
export function dougCentralView(
  stored: unknown,
  memberships: readonly Pick<Membership, "standing">[],
): DougCentralPrefs & { shouldOffer: boolean } {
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
  return t ? (t.length > max ? `${cutText(t, max - 1)}…` : t) : null;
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
    org_context: () => "Mudar o contexto do workspace",
    agent_role: (a) => `Mudar a função de ${a}`,
    agent_access: (a) => `Mudar o que ${a} pode usar`,
    skill: (a) => `Mudar uma habilidade de ${a}`,
    agent_settings: (a) => `Mudar os ajustes de ${a}`,
  },
  en: {
    agent_instructions: (a) => `Change ${a}'s instructions`,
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
      actions: ["approve", "refuse", "delegate"],
      review: false,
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
 * The Portal's posts a client asked to change in this workspace (`portalOf`, ADR doug-0214), without the clients that
 * workspace hid: each workspace reads only its own portal.
 */
async function portalAdjusting(deps: Pick<DougCentralDeps, "db" | "portal">, orgId: string): Promise<PortalItem[]> {
  const portal = await portalOf(deps.db, deps.portal, orgId);
  if (!portal) return [];
  const [items, naming] = await Promise.all([portal.items(), portalClientNaming(deps.db, orgId)]);
  return items.filter((i) => portalColumnOf(i) === "adjusting" && !naming.hidden.has(i.client));
}

/** Each workspace's right hand (one query). */
async function dougsOf(db: Database, orgIds: string[]) {
  if (orgIds.length === 0)
    return new Map<string, { id: string; name: string; handle: string; ownerUserId: string | null }>();
  const rows = await db
    .select({
      id: agents.id,
      orgId: agents.orgId,
      name: agents.name,
      handle: agents.handle,
      ownerUserId: agents.ownerUserId,
    })
    .from(agents)
    .where(
      and(
        inArray(agents.orgId, orgIds),
        eq(agents.builtin, RIGHT_HAND),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
      ),
    );
  return new Map(rows.map((r) => [r.orgId, r]));
}

/** The person's conversation with each Doug, when it exists (one query). */
async function dougDms(db: Database, userId: string, dougs: Map<string, { id: string }>) {
  const keys = [...dougs.entries()].map(([orgId, d]) => ({ orgId, key: personAgentDmKey(userId, d.id) }));
  if (keys.length === 0) return new Map<string, string>();
  const rows = await db
    .select({ id: channels.id, orgId: channels.orgId, dmKey: channels.dmKey })
    .from(channels)
    .where(
      and(
        inArray(
          channels.orgId,
          keys.map((k) => k.orgId),
        ),
        inArray(
          channels.dmKey,
          keys.map((k) => k.key),
        ),
      ),
    );
  const wanted = new Map(keys.map((k) => [k.orgId, k.key]));
  return new Map(rows.filter((r) => wanted.get(r.orgId) === r.dmKey).map((r) => [r.orgId, r.id]));
}

/** The last message of each of those conversations, as a list shows it (`listDms`'s rule). */
async function lastMessages(db: Database, dms: Map<string, string>) {
  const pairs = [...dms.entries()];
  if (pairs.length === 0)
    return new Map<string, { id: string; body: string; meta: unknown; at: Date; agentId: string | null }>();
  const orgArray = sql`${`{${pairs.map(([o]) => o).join(",")}}`}::uuid[]`;
  const channelArray = sql`${`{${pairs.map(([, c]) => c).join(",")}}`}::uuid[]`;
  const rows = rowsOf<{
    channelId: string;
    id: string;
    body: string;
    meta: unknown;
    createdAt: Date | string;
    agentId: string | null;
  }>(
    await db.execute(sql`select lm.channel_id as "channelId", lm.id, lm.body, lm.meta, lm.created_at as "createdAt",
        lm.author_agent_id as "agentId"
      from unnest(${orgArray}, ${channelArray}) as d(oid, cid)
      join lateral (
        select m.channel_id, m.id, m.body, m.meta, m.created_at, m.author_agent_id
        from ${messages} m
        where m.org_id = d.oid and m.channel_id = d.cid and m.deleted_at is null
          and not (m.author_type = 'person' and m.meta->'routine' is not null)
          and not ${quietNoticeSql(sql`m.meta`)}
          and m.meta->>'mediaAfter' is null
          and not ${silentAutoWorkSql(sql`m.meta`)}
        order by m.created_at desc, m.id desc
        limit 1
      ) lm on true`),
  );
  return new Map(
    rows.map((r) => [
      r.channelId,
      {
        id: r.id,
        body: r.body,
        meta: r.meta,
        at: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
        agentId: r.agentId,
      },
    ]),
  );
}

/** Runs not finished per workspace, and whether its Doug is at work with this person (one query; counts only). */
async function runCounts(db: Database, orgIds: string[], dmIds: string[]) {
  if (orgIds.length === 0) return new Map<string, { working: number; open: number; doug: number }>();
  const orgArray = sql`${`{${orgIds.join(",")}}`}::uuid[]`;
  const dmArray = sql`${`{${dmIds.join(",")}}`}::uuid[]`;
  const statuses = sql`${`{${ACTIVE_RUN_STATUSES.join(",")}}`}::agent_run_status[]`;
  const rows = rowsOf<{ orgId: string; working: number; open: number; doug: number }>(
    await db.execute(sql`select r.org_id as "orgId",
        count(*) filter (where r.status = 'running')::int as working,
        count(*)::int as open,
        count(*) filter (where r.status = 'running' and r.channel_id = any(${dmArray}))::int as doug
      from ${schema.agentRuns} r
      where r.org_id = any(${orgArray}) and r.status = any(${statuses})
      group by r.org_id`),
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
  options: DougCentralOnly & { skipInitiatives?: boolean } = {},
): Promise<DougCentralOverview> {
  const { db } = deps;
  const now = deps.now?.() ?? new Date();
  const [all, person, counts] = await Promise.all([
    dougCentralMemberships(deps, userId),
    personRow(db, userId),
    notificationCountsByOrg({ db, pubsub: deps.pubsub, now: deps.now }, userId).catch(() => []),
  ]);
  const prefs = dougCentralPrefsOf(person?.dougCentral);
  const lang = cardLang(person?.locale);
  const colors = assignDougColors(all.map((m) => ({ orgId: m.orgId, chosen: m.chatPrefs?.dougColor })));
  const memberships = options.only ? all.filter((m) => m.orgId === options.only) : all;
  // A suspended workspace is not read at all (`readRefusal`); one being deleted or on hold is read but not acted on.
  const readable = memberships.filter((m) => !standingIs(standingOf(m.standing), "suspended") && can(m, "read"));
  const dougs = await dougsOf(
    db,
    readable.map((m) => m.orgId),
  );
  const dms = await dougDms(db, userId, dougs);
  const [last, runs] = await Promise.all([
    lastMessages(db, dms),
    runCounts(
      db,
      readable.map((m) => m.orgId),
      [...dms.values()],
    ),
  ]);
  const countOf = new Map(counts.map((c) => [c.orgId, c]));
  const timeoutMs = deps.timeoutMs ?? DOUG_CENTRAL_TIMEOUT_MS;
  const decided = await Promise.all(
    memberships.map(async (m) => {
      const orgId = m.orgId;
      if (!standingIs(standingOf(m.standing), "active") || !can(m, "read"))
        return { orgId, ok: true, list: [], initiatives: [] };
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
  const decisionsOf = new Map(decided.map((d) => [d.orgId, d]));
  const workspaces: DougCentralWorkspace[] = memberships.map((m) => {
    const standing = standingOf(m.standing);
    const doug = dougs.get(m.orgId) ?? null;
    const dmChannelId = dms.get(m.orgId) ?? null;
    const lm = dmChannelId ? last.get(dmChannelId) : undefined;
    const run = runs.get(m.orgId);
    const c = countOf.get(m.orgId);
    const d = decisionsOf.get(m.orgId);
    const color = colors.get(m.orgId) ?? { color: "green" as DougColor, chosen: false };
    const talks =
      standingIs(standing, "active") &&
      !!doug &&
      can(m, "post") &&
      canTalkTo({ ownerUserId: doug.ownerUserId }, userId, speakerOf(m));
    return {
      orgId: m.orgId,
      name: m.orgName,
      logo: m.orgLogo ?? null,
      color: color.color,
      colorChosen: color.chosen,
      standing,
      state: d?.ok === false ? "unavailable" : "ok",
      canTalk: talks,
      doug: doug ? { agentId: doug.id, name: doug.name, handle: doug.handle, dmChannelId } : null,
      activity: { working: run?.working ?? 0, open: run?.open ?? 0, dougWorking: (run?.doug ?? 0) > 0 },
      decisions: d?.list.length ?? 0,
      initiatives: d?.initiatives ?? [],
      unread: standingIs(standing, "suspended") ? 0 : (c?.unread ?? 0),
      waiting: standingIs(standing, "suspended") ? 0 : (c?.waiting ?? 0),
      lastMessage: lm
        ? {
            id: lm.id,
            text: clip(readableWords(lm.body, lm.meta as Record<string, unknown> | null), LAST_MESSAGE_CHARS) ?? "",
            at: lm.at.toISOString(),
            fromDoug: !!doug && lm.agentId === doug.id,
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
