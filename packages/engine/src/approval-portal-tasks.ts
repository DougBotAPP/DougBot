import type { ApprovalPortal, PortalCard, PortalItem, PortalProvider, PubSub } from "@dougbot/adapters";
import { and, asc, type Database, desc, eq, inArray, isNull, schema, sql } from "@dougbot/db";
import { type PortalColumn, portalColumnOf } from "./approval-portal";
import { planCard, schedulePlace } from "./approval-portal-plan";
import { type CardReviewStatus, cardReviews, tieSentCards } from "./approval-portal-reviews";
import { portalsToStep } from "./approval-portal-source";
import {
  localDay,
  type PortalOpenTask,
  portalAssigneeNames,
  portalOpenTasks,
  portalZone,
  shiftDay,
} from "./approval-portal-watch";
import { recordAuditBatch } from "./audit";
import { markOrgResource } from "./cache";
import { requireChannelAccess } from "./channels";
import { deliverNotice, publishDelivery } from "./delivery";
import { openPersonAgentDm } from "./dms";
import { editorPosts, queueEditorFinals, syncEditorStages } from "./editor-delivery";
import { ValidationError } from "./errors";
import { publishMessageCreated, publishOrgEvent } from "./events";
import {
  assigneesNotIn,
  assigneesOf,
  assigneesOfIssue,
  cleanAssignees,
  sameAssignees,
  setAssignees,
} from "./issue-assignees";
import { boardColumns, columnOf } from "./issue-columns";
import { type IssueProjectRef, PROJECTS_MAX, projectByName, projectRef } from "./issue-projects";
import {
  agentWorkOnIssues,
  askAgentToImplement,
  commentIssue,
  type IssueActor,
  type IssueSource,
  type IssueStatus,
  type IssueView,
  publishToTaskReaders,
  taskAudienceOf,
  tiedPeople,
  updateIssue,
  type WorkActor,
} from "./issues";
import { insertMessage, messageView } from "./messages";
import { notifyIssueChanged, notifyMessage } from "./notification-producers";
import { portalAgentWork, portalTaskWork, receivedLine } from "./portal-agent-work";
import { type KeptPlace, keptPlaceOf, restoreVanishedCards } from "./portal-card-keep";
import { type CardWorkflow, cardWorkflowsOf, type PortalApprovalChannel } from "./portal-card-workflow";
import { lastManualStatusChangesAt } from "./portal-task-apply";
import {
  autoStatusFallbackText,
  derivePortalTaskTransition,
  PORTAL_STAGE_STATUS,
  type PortalTaskSyncReason,
  type PortalTaskTrigger,
} from "./portal-task-sync";
import { bringClientNotes } from "./review-rounds";
import { rightHandId } from "./right-hand";
import { queueTaskEnd, tellTaskEnd } from "./right-hand-follow";
import { fireRoutineEvent } from "./routines";
import { admitTaskAgents } from "./task-access";
import { linkTaskThread, taskConversationSummaries } from "./task-conversation";
import { requeueTask } from "./task-queue";
import { followRepeat } from "./task-repeat";
import { canonicalJson } from "./tools/json-schema";
import { syncWikiLinks } from "./wiki-links";
import { type WorkView, workViews } from "./works";

const {
  agents,
  agentWorks,
  artifacts,
  channels,
  issueActivity,
  issueAssignees,
  issueCounters,
  issueProjects,
  issues,
  organizationMembers,
  routines,
  users,
  videoReviews,
} = schema;

/**
 * A card of the approval portal's board is also a task of the workspace (ADR 9001 §11), so it is assigned to a person
 * or an agent, worked on and followed where every other task is. Nothing here asks a model: one pass compares each
 * card with its task and carries what changed on either side to the other. The card owns the post (type, caption,
 * files, dates, labels, list); title, description, production day, who has it and the stage are kept the same on both.
 *
 * What each side had at the last pass is kept on the task (`source.synced`), so a change is told from a difference:
 * the side that moved since then wins, the card when both did.
 */

export { PORTAL_STAGE_STATUS };

export interface PortalTaskDeps {
  db: Database;
  pubsub?: PubSub;
  log?: {
    info?: (message: string, details?: Record<string, unknown>) => void;
    warn: (message: string, details?: Record<string, unknown>) => void;
  };
}

interface Side {
  title: string;
  /** A hash: the text itself is on the card and the task. */
  description: string;
  due: string | null;
  lead: string | null;
}
interface Synced {
  /**
   * `kind`: the post's kind (reel, carousel…), kept for whoever reads the board from the tasks. `item`: the post at
   * the portal the card became, which is what a new version is put on. `note`: when the client last wrote on a post
   * they wait on a change of, so a second request made meanwhile is told from the first.
   */
  card: Side & { stage: PortalColumn; kind?: string; item?: string; note?: string } & KeptPlace;
  issue: Side & { status: IssueStatus };
}

type IssueRow = typeof issues.$inferSelect;
/** What a portal task keeps of its card; `shelved`: canceled because its card went to the client's materials. */
type PortalSource = Record<string, unknown> & { shelved?: boolean };

/** A stage the pass saw change at the portal's side: what the notices are made from. */
export interface PortalStageChange {
  issueId: string;
  number: number;
  client: string;
  cardId: string;
  title: string;
  /** The post's kind on its card (reel, carousel, image, story). */
  kind: string;
  from: PortalColumn;
  to: PortalColumn;
  assignee: WorkActor | null;
  /** The post at the portal, for a signed-in person; null while the card has no post there. */
  link: string | null;
  /** Who the portal says holds the post (a name of its own, as `heldBy` cleans it); null when it names nobody. */
  holder: string | null;
  /** True when the stage transition happened via manual board/card movement rather than a client action on the portal. */
  manual?: boolean;
  /** External approval channel when recorded alongside a manual approval. */
  approvalChannel?: PortalApprovalChannel | null;
}

export interface PortalSyncResult {
  created: number;
  toTasks: number;
  toCards: number;
  changes: PortalStageChange[];
}

const NO_CHANNEL = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = (text: string) => Bun.hash(text).toString(36);

const cardSide = (card: PortalCard, stage: PortalColumn, note?: string | null): Synced["card"] => ({
  title: card.title,
  description: hash(card.description),
  due: card.produceOn,
  lead: card.members[0] ?? null,
  stage,
  kind: card.type,
  ...(card.item ? { item: card.item } : {}),
  ...(note && stage === "adjusting" ? { note } : {}),
  ...keptPlaceOf(card),
});
/** A task as the sync reads it: `lead` is the first of whoever has it (ADR 0188), the card's first member. */
type IssueSideRow = Pick<IssueRow, "title" | "description" | "dueDate" | "status"> & { lead: string | null };

const issueSide = (row: IssueSideRow): Synced["issue"] => ({
  title: row.title,
  description: hash(row.description),
  due: row.dueDate,
  lead: row.lead,
  status: row.status,
});

/** A task with its lead read from who has it: the first in their order, or nobody. */
const withLeadOf = async <T extends IssueRow>(db: Database, row: T): Promise<T & { lead: string | null }> => ({
  ...row,
  lead: (await assigneesOfIssue(db, row.id))[0]?.id ?? null,
});

/**
 * Who has a task once the card's lead is `lead`: the lead first, in place of the one before, everyone else staying
 * (ADR 0188); nobody first when the card has none.
 */
const leadFirst = (had: readonly WorkActor[], lead: WorkActor | null): WorkActor[] => {
  const rest = had.slice(1).filter((a) => !(lead && a.type === lead.type && a.id === lead.id));
  return lead ? [lead, ...rest] : rest;
};

async function ownerOf(db: Database, orgId: string) {
  const [row] = await db
    .select({ userId: organizationMembers.userId, locale: users.locale })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.role, "owner")))
    .orderBy(asc(organizationMembers.createdAt))
    .limit(1);
  return row ?? null;
}

type Writers = NonNullable<Awaited<ReturnType<typeof writers>>>;

/** Who a pass writes as: the right hand, which every workspace has, else the owner. */
async function writers(db: Database, orgId: string) {
  const [owner, rightHand] = await Promise.all([ownerOf(db, orgId), rightHandId(db, orgId)]);
  if (!owner) return null;
  const person: IssueActor = { type: "person", userId: owner.userId };
  const script: IssueActor = rightHand ? { type: "agent", agentId: rightHand, channelId: NO_CHANNEL } : person;
  return { owner: owner.userId, locale: owner.locale, person, script, rightHand };
}

/** Preloaded workspace roster for O(1) assignee and editor-name resolution during a sync pass. */
interface OrgRoster {
  memberIds: Set<string>;
  agentIds: Set<string>;
  editorsByName: Map<string, string>;
}

async function loadOrgRoster(db: Database, orgId: string): Promise<OrgRoster> {
  const [people, team] = await Promise.all([
    db
      .select({ id: organizationMembers.userId, name: users.name, handle: organizationMembers.handle })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(eq(organizationMembers.orgId, orgId)),
    db
      .select({ id: agents.id, name: agents.name, handle: agents.handle })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt))),
  ]);
  const memberIds = new Set(people.map((p) => p.id));
  const agentIds = new Set(team.map((a) => a.id));
  const found = new Map<string, string | null>();
  for (const one of [...people, ...team]) {
    const keys = new Set([plain(one.name.split(/\s+/)[0] ?? ""), plain(one.handle ?? "")]);
    for (const key of keys) {
      if (!key) continue;
      found.set(key, found.has(key) && found.get(key) !== one.id ? null : one.id);
    }
  }
  const editorsByName = new Map([...found].flatMap(([key, id]) => (id ? [[key, id] as const] : [])));
  return { memberIds, agentIds, editorsByName };
}

function resolveRosterAssignee(roster: OrgRoster, id: string | null): WorkActor | null {
  if (!id) return null;
  if (UUID.test(id) && roster.agentIds.has(id)) return { type: "agent", id };
  if (roster.memberIds.has(id)) return { type: "person", id };
  return null;
}

const OPEN_FOR_WORK = new Set<IssueStatus>(["todo", "in_progress", "in_review"]);
const actorOf = (a: IssueActor): WorkActor =>
  a.type === "person" ? { type: "person", id: a.userId } : { type: "agent", id: a.agentId };
const peopleOf = (list: readonly WorkActor[]) => list.filter((a) => a.type === "person").map((a) => a.id);
const agentsOf = (list: readonly WorkActor[]) => list.filter((a) => a.type === "agent").map((a) => a.id);

function checkDueDate(d: string | null | undefined) {
  if (d === undefined || d === null) return d;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) {
    throw new ValidationError("dueDate must be YYYY-MM-DD");
  }
  return d;
}

const cleanProjectName = (name: string) => name.trim().replace(/\s+/g, " ").slice(0, 80).trim();

async function runBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await fn(items[idx] as T);
    }
  });
  await Promise.all(workers);
}

/**
 * A card's task's place on the task board (`board_rank`, lowest first), so whoever has the work sees it in the order
 * the team planned it (ADR 9001, addendum 2026-11-18): by production day, then the card's place in the schedule (its
 * list, then its order there). Always above zero, so a task a person put on top of a column (a negative rank) stays
 * there; a card with no production day comes after the dated ones.
 */
export const scheduleRank = (produceOn: string | null, place: number) => {
  const day = produceOn ? Math.floor(Date.parse(`${produceOn}T00:00:00Z`) / 86_400_000) : Number.NaN;
  return (Number.isFinite(day) ? day : 99_999) * 100_000_000 + place;
};

const stageOf = (card: PortalCard, items: Map<string, PortalItem>, workflow: CardWorkflow | null = null) =>
  planCard(
    card,
    new Map(
      card.item && items.has(`${card.client}/${card.item}`)
        ? [[card.item, items.get(`${card.client}/${card.item}`) as PortalItem]]
        : [],
    ),
    null,
    workflow,
  ).stage;

/** The stages a post with no card is given one in: the ones somebody still has something to do about. */
const ADOPTED: PortalColumn[] = ["approval", "adjusting", "approved"];
const ADOPT_AFTER_MS = 15 * 60_000;

/**
 * The name the portal gives whoever holds a post, as it goes into a line: letters, digits and spaces only, short.
 * It is the portal's word, not ours, so nothing else of it is kept.
 */
const heldBy = (name: string | null | undefined) =>
  (name ?? "")
    .replace(/[^\p{L}\p{N} ._-]/gu, "")
    .trim()
    .slice(0, 40) || null;

const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/** The card's members with `lead` first, in place of the one who led before. */
const withLead = (members: string[], lead: string | null, before: string | null) => {
  const rest = members.filter((m) => m !== lead && m !== before);
  return lead ? [lead, ...rest] : rest;
};

function syncedSourceOf(
  currentSource: Record<string, unknown>,
  client: string,
  cardId: string,
  synced: Synced,
  reviewNow?: CardReviewStatus | null,
) {
  const kept = currentSource as { nudged?: string; asked?: { at: string; told?: boolean }; review?: CardReviewStatus };
  const nudged = kept.nudged;
  const review = reviewNow === undefined ? kept.review : (reviewNow ?? undefined);
  // Since when the client waits on a change: kept while the post is still theirs to get back.
  const asked = synced.card.stage === "adjusting" ? kept.asked : undefined;
  return {
    type: "portal" as const,
    client,
    cardId,
    synced,
    ...(nudged ? { nudged } : {}),
    ...(asked ? { asked } : {}),
    ...(review ? { review } : {}),
  };
}

async function saveSynced(
  db: Database,
  row: IssueRow,
  client: string,
  cardId: string,
  synced: Synced,
  /** What the team decided in Review at this pass; undefined: kept as it was. */
  reviewNow?: CardReviewStatus | null,
) {
  const source = syncedSourceOf(row.source, client, cardId, synced, reviewNow);
  // Compared with the keys in one order: jsonb hands an object back with its keys reordered, so a plain stringify
  // never matched and every pass wrote every card again.
  if (canonicalJson(row.source) === canonicalJson(source)) return;
  await db.update(issues).set({ source }).where(eq(issues.id, row.id));
}

/** Builds IssueView for newly created portal tasks without extra DB queries. */
function newPortalIssueView(
  row: IssueRow,
  assignee: WorkActor | null,
  columns: Awaited<ReturnType<typeof boardColumns>>,
  projectRefs: Map<string, IssueProjectRef>,
): IssueView {
  return {
    id: row.id,
    number: row.number,
    title: row.title,
    description: row.description,
    status: row.status,
    columnId: columnOf(columns, row)?.id ?? null,
    boardRank: row.boardRank,
    priority: row.priority,
    project: (row.projectId && projectRefs.get(row.projectId)) || null,
    assignees: assignee ? [assignee] : [],
    labels: row.labels,
    dueDate: row.dueDate,
    criteria: row.criteria,
    createdBy: { type: row.createdByType as WorkActor["type"], id: row.createdById },
    source: row.source as unknown as IssueSource,
    channelId: row.channelId,
    audience: { mode: "everyone", userIds: [], channelId: null },
    parentIssueId: row.parentIssueId,
    pullRequests: row.pullRequests as unknown as IssueView["pullRequests"],
    githubUrl: row.githubUrl,
    artifacts: [],
    work: null,
    blocked: row.blocked ?? null,
    backgroundWork: null,
    conversation: null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Builds IssueView in bulk for updated portal tasks so pubsub publishes exact views in 1 wave. */
async function buildPortalIssueViews(
  db: Database,
  orgId: string,
  rows: IssueRow[],
  assigneesMap: Map<string, WorkActor[]>,
  columns: Awaited<ReturnType<typeof boardColumns>>,
  projectRefs: Map<string, IssueProjectRef>,
): Promise<IssueView[]> {
  if (rows.length === 0) return [];
  const artifactIds = [...new Set(rows.flatMap((r) => r.artifactIds))];
  const hasChannel = rows.some((r) => r.channelId !== null);
  const hasConv = rows.some((r) => r.conversationChannelId !== null || r.threadRootId !== null);
  const [work, conversations, files, tied, latestWorks] = await Promise.all([
    agentWorkOnIssues(db, rows, assigneesMap),
    hasConv ? taskConversationSummaries(db, rows) : Promise.resolve(new Map()),
    artifactIds.length
      ? db
          .select({
            id: artifacts.id,
            title: artifacts.title,
            type: artifacts.createdByType,
            by: artifacts.createdById,
          })
          .from(artifacts)
          .where(and(inArray(artifacts.id, artifactIds), isNull(artifacts.deletedAt)))
      : Promise.resolve([]),
    hasChannel ? tiedPeople(db, rows) : Promise.resolve(new Map<string, string[]>()),
    db
      .selectDistinctOn([agentWorks.issueId], { id: agentWorks.id, issueId: agentWorks.issueId })
      .from(agentWorks)
      .where(
        inArray(
          agentWorks.issueId,
          rows.map((r) => r.id),
        ),
      )
      .orderBy(agentWorks.issueId, desc(agentWorks.createdAt)),
  ]);
  const worksByIssue = new Map<string, WorkView>();
  if (latestWorks.length > 0) {
    const wViews = await workViews(
      db,
      orgId,
      latestWorks.map((l) => l.id),
    );
    for (const l of latestWorks) {
      const v = wViews.get(l.id);
      if (!v || !l.issueId) continue;
      worksByIssue.set(l.issueId, { ...v, question: null });
    }
  }
  const byId = new Map(files.map((f) => [f.id, f]));
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    title: r.title,
    description: r.description,
    status: r.status,
    columnId: columnOf(columns, r)?.id ?? null,
    boardRank: r.boardRank,
    priority: r.priority,
    project: (r.projectId && projectRefs.get(r.projectId)) || null,
    assignees: assigneesMap.get(r.id) ?? [],
    labels: r.labels,
    dueDate: r.dueDate,
    criteria: r.criteria,
    createdBy: { type: r.createdByType as WorkActor["type"], id: r.createdById },
    source: r.source as unknown as IssueSource,
    channelId: r.channelId,
    audience: taskAudienceOf(r, tied),
    parentIssueId: r.parentIssueId,
    pullRequests: r.pullRequests as unknown as IssueView["pullRequests"],
    githubUrl: r.githubUrl,
    artifacts: r.artifactIds.flatMap((id) => {
      const f = byId.get(id);
      return f ? [{ id: f.id, title: f.title, createdBy: { type: f.type as WorkActor["type"], id: f.by } }] : [];
    }),
    work: work.get(r.id) ?? null,
    blocked: r.blocked ?? null,
    backgroundWork: worksByIssue.get(r.id) ?? null,
    conversation: conversations.get(r.id) ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

async function bulkUpdateIssueSources(db: Database, updates: { id: string; source: Record<string, unknown> }[]) {
  if (updates.length === 0) return;
  await db.execute(sql`update ${issues} as i set source = v.source::jsonb
    from (values ${sql.join(
      updates.map((u) => sql`(${u.id}::uuid, ${JSON.stringify(u.source)})`),
      sql`, `,
    )}) as v(id, source)
    where i.id = v.id`);
}

const reload = async (db: Database, id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0];

/**
 * One pass over the board (or over `only`, one card): a card with no task gets one, and each pair is brought to
 * agree. Safe to run at any time and twice: what already agrees is left alone. A card whose task was deleted keeps
 * none (it says which it had), and a task whose card is gone is left as it is: the pass never deletes either.
 */
export function syncPortalTasks(
  deps: PortalTaskDeps,
  portal: ApprovalPortal,
  orgId: string,
  only?: { cardId: string },
): Promise<PortalSyncResult> {
  // One pass at a time in a process: a card made a moment ago is never given two tasks by two passes.
  const pass = passes.then(() => onePass(deps, portal, orgId, only));
  passes = pass.catch(() => {});
  return pass;
}

let passes: Promise<unknown> = Promise.resolve();

async function onePass(
  deps: PortalTaskDeps,
  portal: ApprovalPortal,
  orgId: string,
  only?: { cardId: string },
): Promise<PortalSyncResult> {
  const { db } = deps;
  const result: PortalSyncResult = { created: 0, toTasks: 0, toCards: 0, changes: [] };
  const who = await writers(db, orgId);
  if (!who) return result;
  const [allCards, allItems] = await Promise.all([portal.cards(), portal.items()]);
  const items = new Map(allItems.map((item) => [`${item.client}/${item.id}`, item]));
  let roster: OrgRoster | null = null;
  const getRoster = async () => {
    roster ??= await loadOrgRoster(db, orgId);
    return roster;
  };
  if (!only) {
    // A card is never lost from the schedule (docs/adr/doug-0065-cards-stay.md): one gone with nobody deleting it comes
    // back where it was, before a post without a card is given a new one.
    try {
      await restoreVanishedCards({ ...deps, writer: who.script }, portal, orgId, allCards, allItems);
    } catch (error) {
      deps.log?.warn("approval portal: vanished cards could not be put back", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // A post that went up some other way and is still open gets a card, so it has a task like any other: what the
    // client says about it reaches someone. Posts already scheduled or out are left as the portal has them.
    const carded = new Set(allCards.flatMap((card) => (card.item ? [`${card.client}/${card.item}`] : [])));
    const toAdopt = allItems.filter((item) => {
      if (carded.has(`${item.client}/${item.id}`) || !ADOPTED.includes(portalColumnOf(item))) return false;
      // One that just went up may be a card's own post, a moment before the card is tied to it.
      const made = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
      return !(Number.isFinite(made) && Date.now() - made < ADOPT_AFTER_MS);
    });
    if (toAdopt.length > 0) {
      const people = (await getRoster()).editorsByName;
      for (const item of toAdopt) {
        try {
          const editor = item.editor ? people.get(plain(item.editor)) : undefined;
          allCards.push(
            await portal.createCard(
              item.client,
              {
                title: item.title.slice(0, 120) || item.id,
                type: item.type,
                item: item.id,
                ...(editor ? { members: [editor] } : {}),
              },
              "sync",
            ),
          );
        } catch (error) {
          deps.log?.warn("approval portal: a post could not be given a card", {
            item: item.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
  const cards = only ? allCards.filter((card) => card.id === only.cardId) : allCards;
  if (cards.length === 0) return result;

  // Preload every per-org table in parallel; chain dependent reads immediately when their prerequisite resolves.
  const rowsPromise = (async () =>
    db
      .select()
      .from(issues)
      .where(and(eq(issues.orgId, orgId), sql`${issues.source}->>'type' = 'portal'`)))();
  const reviewsPromise = cards.some((c) => Boolean(c.item))
    ? tieSentCards(db, orgId, cards, items)
        .catch((error) => {
          deps.log?.warn("approval portal: sent cards could not be tied to their reviews", {
            error: error instanceof Error ? error.message : String(error),
          });
          return 0;
        })
        .then(() => cardReviews(db, orgId, cards))
    : cardReviews(db, orgId, cards);
  const [
    reviews,
    workflows,
    place,
    rows,
    [assigned, manualChanges],
    loadedRoster,
    orgProjects,
    columns,
    routineEventRows,
  ] = await Promise.all([
    reviewsPromise,
    cardWorkflowsOf(db, orgId, cards),
    schedulePlace(
      portal,
      allCards.filter((card) => !card.material && !card.finance),
    ),
    rowsPromise,
    rowsPromise.then((loaded) => {
      const ids = loaded.map((r) => r.id);
      return Promise.all([assigneesOf(db, ids), lastManualStatusChangesAt(db, orgId, ids)] as const);
    }),
    getRoster(),
    db.select().from(issueProjects).where(eq(issueProjects.orgId, orgId)),
    deps.pubsub ? boardColumns(db, orgId) : Promise.resolve([]),
    db
      .select({ event: routines.event })
      .from(routines)
      .where(
        and(
          eq(routines.orgId, orgId),
          eq(routines.active, true),
          isNull(routines.deletedAt),
          eq(routines.triggerType, "event"),
          inArray(routines.event, ["issue.created", "issue.assigned", "issue.status_changed"]),
        ),
      ),
  ]);

  const activeRoutineEvents = new Set(routineEventRows.map((r) => r.event).filter((e): e is string => Boolean(e)));
  const byCard = new Map(rows.map((row) => [(row.source as { cardId?: string }).cardId ?? "", row]));
  const postOf = (card: PortalCard) => (card.item ? items.get(`${card.client}/${card.item}`) : undefined);
  const holderOf = (card: PortalCard) => {
    const name = postOf(card)?.editor;
    const id = name ? loadedRoster.editorsByName.get(plain(name)) : undefined;
    return id ? resolveRosterAssignee(loadedRoster, id) : null;
  };

  const projects = new Map<string, string>();
  for (const row of rows) {
    const client = (row.source as { client?: string }).client;
    if (client && row.projectId && !projects.has(client)) projects.set(client, row.projectId);
  }
  const projectByLower = new Map(orgProjects.map((p) => [p.name.toLowerCase(), p]));
  const projectRefs = new Map(orgProjects.map((p) => [p.id, projectRef(p)]));

  // Pre-create any brand-new client projects in one bulk insert when under the org project cap.
  const missingClients = new Map<string, string>();
  for (const card of cards) {
    if (card.finance || card.material || card.task || byCard.has(card.id)) continue;
    if (stageOf(card, items, workflows.get(card.id) ?? null) === "posted") continue;
    if (projects.has(card.client)) continue;
    const cleaned = cleanProjectName(card.client);
    if (!cleaned) continue;
    const low = cleaned.toLowerCase();
    const existing = projectByLower.get(low);
    if (existing) {
      if (!existing.archivedAt) projects.set(card.client, existing.id);
      continue;
    }
    if (!missingClients.has(low)) missingClients.set(low, cleaned);
  }
  if (missingClients.size > 0 && orgProjects.length + missingClients.size <= PROJECTS_MAX) {
    const insertedProjects = await db
      .insert(issueProjects)
      .values([...missingClients.values()].map((name) => ({ orgId, name, color: "graphite" })))
      .onConflictDoNothing()
      .returning();
    if (insertedProjects.length > 0) {
      for (const p of insertedProjects) {
        projectByLower.set(p.name.toLowerCase(), p);
        projectRefs.set(p.id, projectRef(p));
      }
      await publishOrgEvent(deps.pubsub, { type: "org.broadcast", orgId, event: { type: "issue.projects" } });
    }
  }
  const resolveProjectId = async (client: string) => {
    const projectId = projects.get(client);
    if (projectId) return projectId;
    const cleaned = cleanProjectName(client);
    const existing = cleaned ? projectByLower.get(cleaned.toLowerCase()) : undefined;
    if (existing && !existing.archivedAt) {
      projects.set(client, existing.id);
      return existing.id;
    }
    const created = await projectByName({ db, pubsub: deps.pubsub }, orgId, client, "new");
    projectByLower.set(created.name.toLowerCase(), created);
    projectRefs.set(created.id, projectRef(created));
    projects.set(client, created.id);
    return created.id;
  };

  const passNowMs = Date.now();
  const scriptAuthor = actorOf(who.script);
  const personAuthor = actorOf(who.person);

  interface NewCardPlan {
    order: number;
    id: string;
    card: PortalCard;
    post: PortalItem | undefined;
    stage: PortalColumn;
    title: string;
    description: string;
    dueDate: string | null;
    projectId: string;
    held: WorkActor | null;
    assignee: WorkActor | null;
    status: IssueStatus;
    initial: ReturnType<typeof derivePortalTaskTransition>;
    boardRank: number;
    expectedSynced: Synced;
    source: Record<string, unknown>;
  }

  interface ExistingCardPlan {
    order: number;
    row: IssueRow;
    card: PortalCard;
    post: PortalItem | undefined;
    stage: PortalColumn;
    workflow: CardWorkflow | null;
    noteAt: string | null;
    reviewNow: CardReviewStatus | null | undefined;
    hasToTask: boolean;
    reRank: boolean;
    nextTitle: string;
    nextDesc: string;
    nextDue: string | null;
    nextStatus: IssueStatus;
    nextColumnId: string | null;
    nextBoardRank: number;
    nextStallClearedAt: Date | null;
    nextSource: Record<string, unknown>;
    sourceChanged: boolean;
    hadAssignees: WorkActor[];
    nextAssignees: WorkActor[];
    assigneesChanged: boolean;
    joined: WorkActor[];
    left: WorkActor[];
    reopened: boolean;
    activities: { text: string; event: string; data?: Record<string, unknown> }[];
    autoAudit: {
      reason: PortalTaskSyncReason;
      from: IssueStatus;
      to: IssueStatus;
      details: Record<string, unknown>;
    } | null;
    toCard: Parameters<ApprovalPortal["updateCard"]>[1];
    needsTaskTie: boolean;
    stageChange: PortalStageChange | null;
    issueNow: IssueSideRow;
  }

  const newPlans: NewCardPlan[] = [];
  const updatePlans: ExistingCardPlan[] = [];
  const sourceOnlyUpdates: { id: string; source: Record<string, unknown> }[] = [];
  const cardChanges: { order: number; change: PortalStageChange }[] = [];

  for (let cardIndex = 0; cardIndex < cards.length; cardIndex++) {
    const card = cards[cardIndex] as PortalCard;
    try {
      const workflow = workflows.get(card.id) ?? null;
      const stage = stageOf(card, items, workflow);
      const post = postOf(card);
      const isManualStage = Boolean(workflow && (!post || stage !== portalColumnOf(post)));
      const eventAtMs = workflow?.updatedAt
        ? Math.max(portalEventTimestampMs(card, post) ?? 0, Date.parse(workflow.updatedAt) || 0) || null
        : portalEventTimestampMs(card, post);
      const row = byCard.get(card.id);
      if (card.finance) {
        // A client's finance (ADR 9001 §21) is private and nobody's work: it gets no task, nothing of it is said
        // anywhere, and the task it had (the work was delivered) is closed as done.
        if (row) {
          const transition = derivePortalTaskTransition({
            currentStatus: row.status,
            trigger: { kind: "portal_stage", stage, finance: true },
            nowMs: passNowMs,
            lastManualStatusChangeAtMs: manualChanges.get(row.id) ?? null,
            eventAtMs: eventAtMs ?? passNowMs,
          });
          if (transition.changed) {
            const had = assigned.get(row.id) ?? [];
            updatePlans.push({
              order: cardIndex,
              row,
              card,
              post,
              stage,
              workflow,
              noteAt: null,
              reviewNow: undefined,
              hasToTask: true,
              reRank: false,
              nextTitle: row.title,
              nextDesc: row.description,
              nextDue: row.dueDate,
              nextStatus: transition.nextStatus,
              nextColumnId: null,
              nextBoardRank: -Date.now(),
              nextStallClearedAt: null,
              nextSource: row.source,
              sourceChanged: false,
              hadAssignees: had,
              nextAssignees: had,
              assigneesChanged: false,
              joined: [],
              left: [],
              reopened: OPEN_FOR_WORK.has(transition.nextStatus) && !OPEN_FOR_WORK.has(row.status),
              activities: [
                {
                  text: autoStatusFallbackText(transition.nextStatus, transition.reason),
                  event: "status_changed",
                  data: { from: row.status, to: transition.nextStatus, auto: true, autoReason: transition.reason },
                },
              ],
              autoAudit: {
                reason: transition.reason,
                from: row.status,
                to: transition.nextStatus,
                details: { client: card.client, cardId: card.id },
              },
              toCard: {},
              needsTaskTie: false,
              stageChange: null,
              issueNow: { ...row, status: transition.nextStatus, lead: had[0]?.id ?? null },
            });
          }
        }
        continue;
      }
      if (card.material) {
        // A client's material (ADR 9001 §20) is nobody's work: it gets no task, and an open one is put aside, marked
        // so it opens again if the card goes back to the schedule.
        if (row) {
          const transition = derivePortalTaskTransition({
            currentStatus: row.status,
            trigger: { kind: "portal_stage", stage, material: true },
            nowMs: passNowMs,
            lastManualStatusChangeAtMs: manualChanges.get(row.id) ?? null,
            eventAtMs: eventAtMs ?? passNowMs,
          });
          if (transition.changed) {
            const had = assigned.get(row.id) ?? [];
            updatePlans.push({
              order: cardIndex,
              row,
              card,
              post,
              stage,
              workflow,
              noteAt: null,
              reviewNow: undefined,
              hasToTask: true,
              reRank: false,
              nextTitle: row.title,
              nextDesc: row.description,
              nextDue: row.dueDate,
              nextStatus: transition.nextStatus,
              nextColumnId: null,
              nextBoardRank: -Date.now(),
              nextStallClearedAt: null,
              nextSource: { ...(row.source as PortalSource), shelved: true },
              sourceChanged: true,
              hadAssignees: had,
              nextAssignees: had,
              assigneesChanged: false,
              joined: [],
              left: [],
              reopened: OPEN_FOR_WORK.has(transition.nextStatus) && !OPEN_FOR_WORK.has(row.status),
              activities: [
                {
                  text: autoStatusFallbackText(transition.nextStatus, transition.reason),
                  event: "status_changed",
                  data: { from: row.status, to: transition.nextStatus, auto: true, autoReason: transition.reason },
                },
              ],
              autoAudit: {
                reason: transition.reason,
                from: row.status,
                to: transition.nextStatus,
                details: { client: card.client, cardId: card.id },
              },
              toCard: {},
              needsTaskTie: false,
              stageChange: null,
              issueNow: { ...row, status: transition.nextStatus, lead: had[0]?.id ?? null },
            });
          }
        }
        continue;
      }
      if (row && (row.source as PortalSource).shelved) {
        // Back from the materials: its task opens again where the card stands, and the pair agrees from there.
        const transition = derivePortalTaskTransition({
          currentStatus: row.status,
          trigger: { kind: "portal_stage", stage, postStatus: post?.status ?? null, unshelved: true },
          nowMs: passNowMs,
          lastManualStatusChangeAtMs: manualChanges.get(row.id) ?? null,
          eventAtMs: eventAtMs ?? passNowMs,
        });
        const had = assigned.get(row.id) ?? [];
        const nextStatus = transition.changed ? transition.nextStatus : row.status;
        const issueNow: IssueSideRow = { ...row, status: nextStatus, lead: had[0]?.id ?? null };
        const synced: Synced = { card: cardSide(card, stage, post?.lastNote?.at), issue: issueSide(issueNow) };
        const nextSource = syncedSourceOf(row.source, card.client, card.id, synced);
        const sourceChanged = canonicalJson(row.source) !== canonicalJson(nextSource);
        if (transition.changed) {
          updatePlans.push({
            order: cardIndex,
            row,
            card,
            post,
            stage,
            workflow,
            noteAt: post?.lastNote?.at ?? null,
            reviewNow: undefined,
            hasToTask: true,
            reRank: false,
            nextTitle: row.title,
            nextDesc: row.description,
            nextDue: row.dueDate,
            nextStatus,
            nextColumnId: null,
            nextBoardRank: -Date.now(),
            nextStallClearedAt: null,
            nextSource,
            sourceChanged,
            hadAssignees: had,
            nextAssignees: had,
            assigneesChanged: false,
            joined: [],
            left: [],
            reopened: OPEN_FOR_WORK.has(nextStatus) && !OPEN_FOR_WORK.has(row.status),
            activities: [
              {
                text: autoStatusFallbackText(nextStatus, transition.reason),
                event: "status_changed",
                data: { from: row.status, to: nextStatus, auto: true, autoReason: transition.reason },
              },
            ],
            autoAudit: {
              reason: transition.reason,
              from: row.status,
              to: nextStatus,
              details: { client: card.client, cardId: card.id, stage },
            },
            toCard: {},
            needsTaskTie: false,
            stageChange: null,
            issueNow,
          });
        } else if (sourceChanged) {
          sourceOnlyUpdates.push({ id: row.id, source: nextSource });
        }
        continue;
      }
      if (!row) {
        // Its task was deleted on purpose, or it is out already: neither gets a task now.
        if (card.task || stage === "posted") continue;
        const title = card.title.trim().slice(0, 300);
        if (!title) throw new ValidationError("title is required");
        const description = (card.description ?? "").slice(0, 50_000);
        const dueDate = checkDueDate(card.produceOn) ?? null;
        const projectId = await resolveProjectId(card.client);
        const held = stage === "adjusting" && card.members.length === 0 ? holderOf(card) : null;
        const assignee = held ?? resolveRosterAssignee(loadedRoster, card.members[0] ?? null);
        const initial = derivePortalTaskTransition({
          currentStatus: "todo",
          trigger: {
            kind: "portal_stage",
            stage,
            postStatus: post?.status ?? null,
            cardDone: card.done && !card.item,
          },
          nowMs: passNowMs,
        });
        const status: IssueStatus = initial.changed ? initial.nextStatus : "todo";
        const boardRank = scheduleRank(card.produceOn, place(card));
        const id = Bun.randomUUIDv7();
        const expectedTied = held ? { ...card, task: id, members: [held.id] } : { ...card, task: id };
        const expectedSynced: Synced = {
          card: cardSide(expectedTied, stage, post?.lastNote?.at),
          issue: issueSide({ title, description, dueDate, status, lead: assignee?.id ?? null }),
        };
        const source = {
          type: "portal" as const,
          client: card.client,
          cardId: card.id,
          synced: expectedSynced,
        };
        newPlans.push({
          order: cardIndex,
          id,
          card,
          post,
          stage,
          title,
          description,
          dueDate,
          projectId,
          held,
          assignee,
          status,
          initial,
          boardRank,
          expectedSynced,
          source,
        });
        continue;
      }

      const was = (row.source as { synced?: Synced }).synced ?? null;
      const noteAt = post?.lastNote?.at ?? null;
      const had = assigned.get(row.id) ?? [];
      const rowLead = had[0]?.id ?? null;
      const nowSide = { card: cardSide(card, stage, noteAt), issue: issueSide({ ...row, lead: rowLead }) };
      const toTask: Parameters<typeof updateIssue>[4] = {};
      const toCard: Parameters<ApprovalPortal["updateCard"]>[1] = {};
      // Each field on its own: the card's change goes to the task; else the task's goes to the card.
      const moved = <K extends keyof Side>(key: K) => ({
        card: !was || was.card[key] !== nowSide.card[key],
        issue: Boolean(was) && was?.issue[key] !== nowSide.issue[key],
      });
      const title = moved("title");
      if (title.card) {
        if (row.title !== card.title) toTask.title = card.title;
      } else if (title.issue) toCard.title = row.title.slice(0, 120);
      const description = moved("description");
      if (description.card) {
        if (row.description !== card.description) toTask.description = card.description;
      } else if (description.issue) toCard.description = row.description.slice(0, 20_000);
      const due = moved("due");
      if (due.card) {
        if (row.dueDate !== card.produceOn) toTask.dueDate = card.produceOn;
      } else if (due.issue) toCard.produceOn = row.dueDate;
      const lead = moved("lead");
      if (lead.card) {
        const assignee = resolveRosterAssignee(loadedRoster, nowSide.card.lead);
        const same = (assignee?.id ?? null) === rowLead;
        // A member the task can't take (someone who left) leaves the task's assignee as it is. The card's lead is the
        // task's first assignee; the others stay on it.
        if (!same && (assignee || !nowSide.card.lead)) toTask.assignees = leadFirst(had, assignee);
      } else if (lead.issue) {
        toCard.members = withLead(card.members, rowLead, was?.card.lead ?? null);
      }
      const manualAt = manualChanges.get(row.id) ?? null;
      const stageMoved = !was || was.card.stage !== stage;
      if (stageMoved) {
        const transition = derivePortalTaskTransition({
          currentStatus: row.status,
          trigger: {
            kind: "portal_stage",
            stage,
            fromStage: was?.card.stage ?? null,
            postStatus: post?.status ?? null,
            cardDone: card.done && !card.item,
          },
          nowMs: passNowMs,
          lastManualStatusChangeAtMs: manualAt,
          // A live stage transition observed since the last pass falls back to `passNowMs` when the portal adapter
          // carries no wall-clock timestamp; an initial sync (`!was`) does not override a recent manual move.
          eventAtMs: eventAtMs ?? (was ? passNowMs : null),
        });
        if (transition.changed) {
          toTask.status = transition.nextStatus;
          toTask.autoStatus = {
            reason: transition.reason,
            details: {
              client: card.client,
              cardId: card.id,
              stage,
              ...(post ? { itemId: post.id, postStatus: post.status } : {}),
            },
          };
        }
      } else if (was && was.issue.status !== row.status && !card.item && !workflow) {
        // Before the post goes up (and without a manual workflow stage) the task's board moves the card too.
        const state = row.status === "todo" ? "todo" : row.status === "in_progress" ? "doing" : null;
        if (state && state !== card.state) toCard.state = state;
      }
      // What the team decided in Review moves the task, once per decision, while the post isn't with the client: in
      // Review and approved (waiting to go up) it is in review, sent back it is in progress again. The stage the
      // portal gives the post once it is sent is the task's from then on (ADR 9001, addendum 2026-11-18).
      const reviewNow = card.item || card.done ? null : (reviews.get(card.id)?.status ?? null);
      const reviewWas = (row.source as { review?: CardReviewStatus }).review ?? null;
      if (reviewNow && reviewNow !== reviewWas && toTask.status === undefined) {
        const transition = derivePortalTaskTransition({
          currentStatus: row.status,
          trigger: { kind: "team_review", reviewStatus: reviewNow },
          nowMs: passNowMs,
          lastManualStatusChangeAtMs: manualAt,
          eventAtMs: passNowMs,
        });
        if (transition.changed) {
          toTask.status = transition.nextStatus;
          toTask.autoStatus = {
            reason: transition.reason,
            details: { client: card.client, cardId: card.id, reviewStatus: reviewNow },
          };
        }
      }
      // The schedule orders its tasks: a card moved in its list, to another list or to another day moves its task.
      const rank = scheduleRank(toTask.dueDate !== undefined ? toTask.dueDate : row.dueDate, place(card));
      const reRank = row.boardRank !== rank && row.status !== "done" && row.status !== "canceled";
      // A change the client asked for, on a post nobody has: whoever the portal says holds it takes it.
      if (stageMoved && stage === "adjusting" && !rowLead && !nowSide.card.lead && toTask.assignees === undefined) {
        const held = holderOf(card);
        if (held) {
          toTask.assignees = [held];
          toCard.members = withLead(card.members, held.id, null);
        }
      }

      const hasToTask = Object.keys(toTask).length > 0;
      const nextDue = toTask.dueDate !== undefined ? (checkDueDate(toTask.dueDate) ?? null) : row.dueDate;
      const nextTitle =
        toTask.title?.trim() && toTask.title.trim() !== row.title ? toTask.title.trim().slice(0, 300) : row.title;
      const nextDesc =
        toTask.description !== undefined && toTask.description !== row.description
          ? toTask.description.slice(0, 50_000)
          : row.description;
      const nextStatus = toTask.status && toTask.status !== row.status ? toTask.status : row.status;
      const statusChanged = nextStatus !== row.status;
      const nextColumnId = statusChanged ? null : row.columnId;
      const nextStallClearedAt = statusChanged ? null : row.stallClearedAt;
      let nextBoardRank = row.boardRank;
      if (hasToTask) {
        if ((toTask.status && toTask.status !== "done" && toTask.status !== "canceled") || reRank) {
          nextBoardRank = rank;
        } else if (statusChanged) {
          nextBoardRank = -Date.now();
        }
      } else if (reRank) {
        nextBoardRank = rank;
      }

      const nextAssignees = toTask.assignees !== undefined ? cleanAssignees(toTask.assignees) : had;
      const assigneesChanged = toTask.assignees !== undefined && !sameAssignees(nextAssignees, had);
      const joined = toTask.assignees !== undefined ? assigneesNotIn(nextAssignees, had) : [];
      const left = toTask.assignees !== undefined ? assigneesNotIn(had, nextAssignees) : [];
      const activities: { text: string; event: string; data?: Record<string, unknown> }[] = [];
      let autoAudit: ExistingCardPlan["autoAudit"] = null;
      if (hasToTask) {
        if (nextTitle !== row.title) activities.push({ text: "renamed the issue", event: "renamed" });
        if (nextDesc !== row.description)
          activities.push({ text: "edited the description", event: "description_changed" });
        if (statusChanged && toTask.autoStatus) {
          activities.push({
            text: autoStatusFallbackText(nextStatus, toTask.autoStatus.reason),
            event: "status_changed",
            data: { from: row.status, to: nextStatus, auto: true, autoReason: toTask.autoStatus.reason },
          });
          autoAudit = {
            reason: toTask.autoStatus.reason,
            from: row.status,
            to: nextStatus,
            details: toTask.autoStatus.details ?? {},
          };
        }
        for (const assignee of joined)
          activities.push({ text: "assigned the issue", event: "assigned", data: { assignee } });
        for (const assignee of left) {
          activities.push({ text: "removed an assignee", event: "assigned", data: { assignee, removed: true } });
        }
        if (toTask.dueDate !== undefined) {
          activities.push({
            text: toTask.dueDate ? `set the due date to ${toTask.dueDate}` : "removed the due date",
            event: "due_date",
            data: { dueDate: toTask.dueDate || null },
          });
        }
      }

      const issueNow: IssueSideRow = {
        title: nextTitle,
        description: nextDesc,
        dueDate: nextDue,
        status: nextStatus,
        lead: nextAssignees[0]?.id ?? null,
      };
      const needsCardUpdate = Object.keys(toCard).length > 0;
      const needsTaskTie = !card.task;
      const predictedSource =
        !needsCardUpdate && !needsTaskTie
          ? syncedSourceOf(
              row.source,
              card.client,
              card.id,
              { card: cardSide(card, stage, noteAt), issue: issueSide(issueNow) },
              reviewNow,
            )
          : row.source;
      const sourceChanged =
        !needsCardUpdate && !needsTaskTie && canonicalJson(row.source) !== canonicalJson(predictedSource);

      // The client wrote again on a post they already wait on a change of: one more request, told like the first.
      const again =
        !stageMoved && stage === "adjusting" && Boolean(was?.card.note && noteAt && was.card.note !== noteAt);
      const stageChange: PortalStageChange | null =
        was && (stageMoved || again)
          ? {
              issueId: row.id,
              number: row.number,
              client: card.client,
              cardId: card.id,
              title: card.title,
              kind: card.type,
              from: was.card.stage,
              to: stage,
              assignee: issueNow.lead ? resolveRosterAssignee(loadedRoster, issueNow.lead) : null,
              link: post?.link || null,
              holder: heldBy(post?.editor),
              ...(isManualStage ? { manual: true, approvalChannel: workflow?.approvalChannel ?? null } : {}),
            }
          : null;

      if (hasToTask || reRank || needsCardUpdate || needsTaskTie) {
        updatePlans.push({
          order: cardIndex,
          row,
          card,
          post,
          stage,
          workflow,
          noteAt,
          reviewNow,
          hasToTask,
          reRank,
          nextTitle,
          nextDesc,
          nextDue,
          nextStatus,
          nextColumnId,
          nextBoardRank,
          nextStallClearedAt,
          nextSource: predictedSource,
          sourceChanged,
          hadAssignees: had,
          nextAssignees,
          assigneesChanged,
          joined,
          left,
          reopened: statusChanged && OPEN_FOR_WORK.has(nextStatus) && !OPEN_FOR_WORK.has(row.status),
          activities,
          autoAudit,
          toCard,
          needsTaskTie,
          stageChange,
          issueNow,
        });
      } else {
        if (sourceChanged) sourceOnlyUpdates.push({ id: row.id, source: predictedSource });
        if (stageChange) cardChanges.push({ order: cardIndex, change: stageChange });
      }
    } catch (error) {
      // One card that can't be brought in step never stops the others: the next pass tries it again.
      deps.log?.warn("approval portal: a card and its task could not be put in step", {
        card: card.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 1. Bulk create all new portal tasks in one transaction.
  const createdRows: { plan: NewCardPlan; row: IssueRow }[] = [];
  if (newPlans.length > 0) {
    const now = new Date();
    const insertedRows = await db.transaction(async (tx) => {
      const [counter] = await tx
        .insert(issueCounters)
        .values({ orgId, last: newPlans.length })
        .onConflictDoUpdate({
          target: issueCounters.orgId,
          set: { last: sql`${issueCounters.last} + ${newPlans.length}` },
        })
        .returning({ last: issueCounters.last });
      const firstNumber = (counter?.last ?? newPlans.length) - newPlans.length + 1;
      const inserted = await tx
        .insert(issues)
        .values(
          newPlans.map((p, idx) => ({
            id: p.id,
            orgId,
            number: firstNumber + idx,
            title: p.title,
            description: p.description,
            status: p.status,
            columnId: null,
            boardRank: p.boardRank,
            priority: "normal" as const,
            projectId: p.projectId,
            labels: [],
            dueDate: p.dueDate,
            githubUrl: null,
            criteria: [],
            source: p.source,
            channelId: null,
            restricted: false,
            audienceUserIds: [],
            parentIssueId: null,
            createdByType: personAuthor.type,
            createdById: personAuthor.id,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .returning();
      markOrgResource(orgId, "issues");

      const openOffsets = new Map<string, number>();
      const assigneeRows = newPlans.flatMap((p) => {
        if (!p.assignee) return [];
        const key = `${p.assignee.type}:${p.assignee.id}`;
        const prev = openOffsets.get(key) ?? 0;
        const offset = prev + 1;
        if (OPEN_FOR_WORK.has(p.status)) openOffsets.set(key, offset);
        return [
          {
            orgId,
            issueId: p.id,
            assigneeType: p.assignee.type,
            assigneeId: p.assignee.id,
            position: 0,
            queuePosition: sql`(select coalesce(max(qa.queue_position), 0) + ${offset} from ${issueAssignees} qa
              join ${issues} q on q.id = qa.issue_id
              where qa.org_id = ${orgId}::uuid and qa.assignee_type = ${p.assignee.type} and qa.assignee_id = ${p.assignee.id}
                and q.status in ('todo', 'in_progress', 'in_review'))`,
          },
        ];
      });
      if (assigneeRows.length > 0) {
        await tx.insert(issueAssignees).values(assigneeRows);
      }

      const activityRows = newPlans.flatMap((p) => {
        const list: (typeof issueActivity.$inferInsert)[] = [
          {
            orgId,
            issueId: p.id,
            kind: "event",
            authorType: personAuthor.type,
            authorId: personAuthor.id,
            text: "created the issue",
            event: "created",
            data: {},
            createdAt: now,
          },
        ];
        if (p.initial.changed) {
          list.push({
            orgId,
            issueId: p.id,
            kind: "event",
            authorType: scriptAuthor.type,
            authorId: scriptAuthor.id,
            text: autoStatusFallbackText(p.initial.nextStatus, p.initial.reason),
            event: "status_changed",
            data: { from: "todo", to: p.initial.nextStatus, auto: true, autoReason: p.initial.reason },
            createdAt: now,
          });
        }
        return list;
      });
      if (activityRows.length > 0) {
        await tx.insert(issueActivity).values(activityRows);
      }

      const insertedById = new Map(inserted.map((r) => [r.id, r]));
      const auditEntries = newPlans.flatMap((p) => {
        if (!p.initial.changed) return [];
        const insertedRow = insertedById.get(p.id);
        return [
          {
            actor: { type: "system" as const, id: null },
            action: "issue.status_auto_changed",
            target: { type: "issue", id: p.id },
            details: {
              number: insertedRow?.number,
              from: "todo",
              to: p.initial.nextStatus,
              reason: p.initial.reason,
              client: p.card.client,
              cardId: p.card.id,
              stage: p.stage,
              ...(p.post ? { postStatus: p.post.status } : {}),
            },
          },
        ];
      });
      if (auditEntries.length > 0) {
        await recordAuditBatch(tx, orgId, auditEntries);
      }

      await tx
        .insert(schema.outbox)
        .values(
          newPlans.map((p) => ({
            orgId,
            kind: "search.index",
            payload: { kind: "issue", sourceId: p.id },
            nextAttemptAt: now,
            maxAttempts: 8,
          })),
        )
        .onConflictDoNothing();

      for (const p of newPlans) {
        if (p.description.includes("[[")) {
          await syncWikiLinks(tx, orgId, { type: "issue", id: p.id, channelId: null }, p.description);
        }
      }
      return inserted;
    });

    const insertedById = new Map(insertedRows.map((r) => [r.id, r]));
    for (const plan of newPlans) {
      const inserted = insertedById.get(plan.id);
      if (inserted) createdRows.push({ plan, row: inserted });
    }
  }

  // 2. Bulk update all modified existing tasks in one statement (+ tx if activity/audit/assignees/outbox needed).
  const dbChangedExisting = updatePlans.filter((p) => p.hasToTask || p.reRank || p.sourceChanged);
  const updatedRowById = new Map<string, IssueRow>();
  const taskEndPayloads: Record<string, unknown>[] = [];
  if (dbChangedExisting.length > 0 || sourceOnlyUpdates.length > 0) {
    const now = new Date();
    const needsTx = dbChangedExisting.some(
      (p) => p.hasToTask || p.assigneesChanged || p.reopened || p.activities.length > 0 || p.autoAudit !== null,
    );
    const applyUpdates = async (ex: typeof db) => {
      if (dbChangedExisting.length > 0) {
        const returned = await ex.execute(sql`update ${issues} as i set
            title = v.title,
            description = v.description,
            due_date = v.due_date,
            status = v.status,
            column_id = v.column_id,
            board_rank = v.board_rank,
            stall_cleared_at = v.stall_cleared_at,
            source = v.source,
            updated_at = v.updated_at
          from (values ${sql.join(
            dbChangedExisting.map((p) => {
              const updatedAt = p.hasToTask ? now : p.row.updatedAt;
              return sql`(${p.row.id}::uuid, ${p.nextTitle}::text, ${p.nextDesc}::text, ${p.nextDue}::date, ${p.nextStatus}::issue_status, ${p.nextColumnId}::uuid, ${p.nextBoardRank}::double precision, ${p.nextStallClearedAt}::timestamptz, ${JSON.stringify(p.nextSource)}::jsonb, ${updatedAt}::timestamptz)`;
            }),
            sql`, `,
          )}) as v(id, title, description, due_date, status, column_id, board_rank, stall_cleared_at, source, updated_at)
          where i.id = v.id`);
        void returned;
        for (const p of dbChangedExisting) {
          updatedRowById.set(p.row.id, {
            ...p.row,
            title: p.nextTitle,
            description: p.nextDesc,
            dueDate: p.nextDue,
            status: p.nextStatus,
            columnId: p.nextColumnId,
            boardRank: p.nextBoardRank,
            stallClearedAt: p.nextStallClearedAt,
            source: p.nextSource,
            updatedAt: p.hasToTask ? now : p.row.updatedAt,
          });
        }
      }
      if (sourceOnlyUpdates.length > 0) {
        await bulkUpdateIssueSources(ex, sourceOnlyUpdates);
      }

      if (!needsTx) return;

      for (const p of dbChangedExisting) {
        if (p.assigneesChanged) {
          await setAssignees(ex, { id: p.row.id, orgId }, p.nextAssignees);
        }
        if (p.reopened) {
          await requeueTask(ex, { id: p.row.id, orgId });
        }
      }

      const activityRows = dbChangedExisting.flatMap((p) =>
        p.activities.map((a) => ({
          orgId,
          issueId: p.row.id,
          kind: "event" as const,
          authorType: scriptAuthor.type,
          authorId: scriptAuthor.id,
          text: a.text,
          event: a.event,
          data: a.data ?? {},
          createdAt: now,
        })),
      );
      if (activityRows.length > 0) {
        await ex.insert(issueActivity).values(activityRows);
      }

      const auditEntries = dbChangedExisting.flatMap((p) =>
        p.autoAudit
          ? [
              {
                actor: { type: "system" as const, id: null },
                action: "issue.status_auto_changed",
                target: { type: "issue", id: p.row.id },
                details: {
                  number: p.row.number,
                  from: p.autoAudit.from,
                  to: p.autoAudit.to,
                  reason: p.autoAudit.reason,
                  ...p.autoAudit.details,
                },
              },
            ]
          : [],
      );
      if (auditEntries.length > 0) {
        await recordAuditBatch(ex, orgId, auditEntries);
      }

      const toIndex = dbChangedExisting.filter((p) => p.hasToTask);
      if (toIndex.length > 0) {
        await ex
          .insert(schema.outbox)
          .values(
            toIndex.map((p) => ({
              orgId,
              kind: "search.index",
              payload: { kind: "issue", sourceId: p.row.id },
              nextAttemptAt: now,
              maxAttempts: 8,
            })),
          )
          .onConflictDoNothing();
      }

      for (const p of dbChangedExisting) {
        if (p.nextDesc !== p.row.description && (p.nextDesc.includes("[[") || p.row.description.includes("[["))) {
          await syncWikiLinks(ex, orgId, { type: "issue", id: p.row.id, channelId: p.row.channelId }, p.nextDesc);
        }
        const updatedRow = updatedRowById.get(p.row.id);
        if (updatedRow && updatedRow.status !== p.row.status && updatedRow.conversationChannelId) {
          const ended = await queueTaskEnd(ex, updatedRow, scriptAuthor);
          if (ended) taskEndPayloads.push(ended);
        }
      }
    };

    if (needsTx) {
      await db.transaction((tx) => applyUpdates(tx as unknown as typeof db));
    } else {
      await applyUpdates(db);
    }

    for (const p of dbChangedExisting) {
      if (p.hasToTask && !p.card.finance && !p.card.material && !(p.row.source as PortalSource).shelved) {
        result.toTasks++;
      }
    }
  }

  // 3. Apply portal-side card updates with bounded concurrency and per-card error isolation.
  const postSourceUpdates: { id: string; source: Record<string, unknown> }[] = [];
  if (createdRows.length > 0) {
    await runBounded(createdRows, 5, async ({ plan, row }) => {
      try {
        const tied = await portal.updateCard(
          plan.card.id,
          { task: row.id, ...(plan.held ? { members: [plan.held.id] } : {}) },
          "sync",
        );
        const actualCardSide = cardSide(tied, plan.stage, plan.post?.lastNote?.at);
        if (canonicalJson(actualCardSide) !== canonicalJson(plan.expectedSynced.card)) {
          const corrected = {
            type: "portal" as const,
            client: plan.card.client,
            cardId: plan.card.id,
            synced: { card: actualCardSide, issue: plan.expectedSynced.issue },
          };
          postSourceUpdates.push({ id: row.id, source: corrected });
        }
        result.created++;
        if (plan.stage === "adjusting") {
          cardChanges.push({
            order: plan.order,
            change: {
              issueId: row.id,
              number: row.number,
              client: plan.card.client,
              cardId: plan.card.id,
              title: plan.card.title,
              kind: plan.card.type,
              from: "approval",
              to: plan.stage,
              assignee: plan.assignee,
              link: plan.post?.link || null,
              holder: heldBy(plan.post?.editor),
            },
          });
        }
      } catch (error) {
        postSourceUpdates.push({
          id: row.id,
          source: { type: "portal", client: plan.card.client, cardId: plan.card.id },
        });
        deps.log?.warn("approval portal: a card and its task could not be put in step", {
          card: plan.card.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  const existingNeedingPortal = updatePlans.filter((p) => Object.keys(p.toCard).length > 0 || p.needsTaskTie);
  for (const p of updatePlans) {
    if (p.stageChange && Object.keys(p.toCard).length === 0 && !p.needsTaskTie) {
      cardChanges.push({ order: p.order, change: p.stageChange });
    }
  }
  if (existingNeedingPortal.length > 0) {
    await runBounded(existingNeedingPortal, 5, async (p) => {
      try {
        let cardNow = p.card;
        if (Object.keys(p.toCard).length > 0) {
          cardNow = await portal.updateCard(p.card.id, p.toCard, "sync");
          result.toCards++;
        }
        if (p.needsTaskTie) await portal.updateCard(p.card.id, { task: p.row.id }, "sync");
        const stageNow = stageOf(cardNow, items, p.workflow);
        const currentSource = updatedRowById.get(p.row.id)?.source ?? p.row.source;
        const nextSource = syncedSourceOf(
          currentSource,
          p.card.client,
          p.card.id,
          { card: cardSide(cardNow, stageNow, p.noteAt), issue: issueSide(p.issueNow) },
          p.reviewNow,
        );
        if (canonicalJson(currentSource) !== canonicalJson(nextSource)) {
          postSourceUpdates.push({ id: p.row.id, source: nextSource });
        }
        if (p.stageChange) cardChanges.push({ order: p.order, change: p.stageChange });
      } catch (error) {
        deps.log?.warn("approval portal: a card and its task could not be put in step", {
          card: p.card.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  if (postSourceUpdates.length > 0) {
    await bulkUpdateIssueSources(db, postSourceUpdates);
  }

  // Preserve original card order for stage change announcements.
  cardChanges.sort((a, b) => a.order - b.order);
  for (const c of cardChanges) result.changes.push(c.change);

  // 4. Post-commit side effects: pubsub, notifications, task-agent admissions, repeats, and event routines.
  if (deps.pubsub) {
    for (const { plan, row } of createdRows) {
      const view = newPortalIssueView(row, plan.assignee, columns, projectRefs);
      await publishOrgEvent(deps.pubsub, {
        type: "org.broadcast",
        orgId,
        event: { type: "issue.created", issue: view },
      });
    }
    const pubsubUpdatedPlans = dbChangedExisting.filter((p) => p.hasToTask || p.reRank);
    if (pubsubUpdatedPlans.length > 0) {
      const updatedRows = pubsubUpdatedPlans
        .map((p) => updatedRowById.get(p.row.id))
        .filter((r): r is IssueRow => Boolean(r));
      const updatedAssignees = new Map(pubsubUpdatedPlans.map((p) => [p.row.id, p.nextAssignees]));
      const updatedViews = await buildPortalIssueViews(db, orgId, updatedRows, updatedAssignees, columns, projectRefs);
      for (const view of updatedViews) {
        await publishToTaskReaders({ db, pubsub: deps.pubsub }, orgId, view, { type: "issue.updated", issue: view });
      }
    }
  }

  const sideEffects: Promise<unknown>[] = [];
  for (const { plan, row } of createdRows) {
    if (plan.assignee?.type === "person" && plan.assignee.id !== who.owner) {
      sideEffects.push(
        notifyIssueChanged({ db, pubsub: deps.pubsub }, personAuthor, null, row, {
          added: [plan.assignee],
          removed: [],
        }).catch(() => {}),
      );
    }
    if (activeRoutineEvents.has("issue.created")) {
      sideEffects.push(
        fireRoutineEvent(
          { db },
          orgId,
          "issue.created",
          { summary: `New issue #${row.number} (id ${row.id})`, issueId: row.id, number: row.number, origin: "person" },
          { dedupeKey: `issue:${row.id}` },
        ).catch(() => 0),
      );
    }
    if (plan.assignee && activeRoutineEvents.has("issue.assigned")) {
      const assignees = [plan.assignee];
      sideEffects.push(
        fireRoutineEvent(
          { db },
          orgId,
          "issue.assigned",
          {
            summary: `Issue #${row.number} assigned (id ${row.id})`,
            issueId: row.id,
            number: row.number,
            assignees,
            origin: "person",
          },
          { dedupeKey: `issue.assigned:${row.id}:${plan.assignee.type}:${plan.assignee.id}` },
        ).catch(() => 0),
      );
    }
  }

  for (const p of dbChangedExisting) {
    const updatedRow = updatedRowById.get(p.row.id);
    if (!updatedRow) continue;
    const joinedAgents = agentsOf(p.joined);
    if (joinedAgents.length > 0 && updatedRow.conversationChannelId) {
      sideEffects.push(admitTaskAgents(db, orgId, updatedRow.conversationChannelId, { ids: joinedAgents }));
    }
    if (p.joined.length > 0 || p.left.length > 0 || updatedRow.status !== p.row.status) {
      sideEffects.push(
        notifyIssueChanged({ db, pubsub: deps.pubsub }, scriptAuthor, p.row, updatedRow, {
          added: p.joined,
          removed: p.left,
        }).catch(() => {}),
      );
    }
    if (updatedRow.status !== p.row.status && updatedRow.repeat) {
      sideEffects.push(followRepeat({ db, pubsub: deps.pubsub }, p.row, updatedRow).catch(() => null));
    }
    if (!who.rightHand && (updatedRow.status !== p.row.status || p.joined.length > 0)) {
      if (updatedRow.status !== p.row.status && activeRoutineEvents.has("issue.status_changed")) {
        sideEffects.push(
          fireRoutineEvent(
            { db },
            orgId,
            "issue.status_changed",
            {
              summary: `Issue #${updatedRow.number} status changed from ${p.row.status} to ${updatedRow.status} (id ${updatedRow.id})`,
              issueId: updatedRow.id,
              number: updatedRow.number,
              fromStatus: p.row.status,
              toStatus: updatedRow.status,
              origin: "person",
            },
            {
              dedupeKey: `issue.status_changed:${updatedRow.id}:${updatedRow.status}:${updatedRow.updatedAt.getTime()}`,
            },
          ).catch(() => 0),
        );
      }
      if (p.joined.length > 0 && activeRoutineEvents.has("issue.assigned")) {
        sideEffects.push(
          fireRoutineEvent(
            { db },
            orgId,
            "issue.assigned",
            {
              summary: `Issue #${updatedRow.number} assigned (id ${updatedRow.id})`,
              issueId: updatedRow.id,
              number: updatedRow.number,
              assignees: p.joined,
              origin: "person",
            },
            {
              dedupeKey: `issue.assigned:${updatedRow.id}:${p.joined.map((a) => `${a.type}:${a.id}`).join(",")}:${updatedRow.updatedAt.getTime()}`,
            },
          ).catch(() => 0),
        );
      }
    }
  }
  for (const ended of taskEndPayloads) {
    sideEffects.push(tellTaskEnd({ db, pubsub: deps.pubsub }, orgId, ended).catch(() => {}));
  }
  if (sideEffects.length > 0) await Promise.all(sideEffects);

  return result;
}

/** The task that stands for a card, when it has one. */
export async function portalTaskOf(db: Database, orgId: string, cardId: string) {
  const [row] = await db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.orgId, orgId),
        sql`${issues.source}->>'type' = 'portal'`,
        sql`${issues.source}->>'cardId' = ${cardId}`,
      ),
    );
  return row ?? null;
}

/** Each card's task as the board shows it: its number and who has it. */
export async function portalTaskRefs(db: Database, orgId: string) {
  const rows = await db
    .select({
      id: issues.id,
      number: issues.number,
      source: issues.source,
    })
    .from(issues)
    .where(and(eq(issues.orgId, orgId), sql`${issues.source}->>'type' = 'portal'`));
  // The board shows one: the first of whoever has the task (ADR 0188), the card's lead.
  const who = await assigneesOf(
    db,
    rows.map((r) => r.id),
  );
  return new Map(
    rows.map((row) => [
      (row.source as { cardId?: string }).cardId ?? "",
      { id: row.id, number: row.number, assignee: (who.get(row.id)?.[0] ?? null) as WorkActor | null },
    ]),
  );
}

/**
 * A person put an agent on a card: the task reaches the agent at once, as "ask an agent" on the task does, and starts
 * now or waits its turn in the agent's queue (docs/adr/doug-0104-portal-agent-queue.md). Once per card and agent:
 * while the agent is on the task or it waits in line, saving the card again starts nothing. The agent then tells the
 * person in their conversation that it got the task, and whether it is on it or where it is in line. Returns false
 * when the card has no task, the agent already has it, or the agent isn't one the person may ask.
 */
export async function startPortalAgent(
  deps: PortalTaskDeps,
  userId: string,
  orgId: string,
  cardId: string,
  agentId: string,
) {
  const row = await portalTaskOf(deps.db, orgId, cardId);
  if (!row || !deps.pubsub) return false;
  if ((await portalTaskWork(deps.db, orgId, row.id))?.agentId === agentId) return false;
  await askAgentToImplement({ db: deps.db, pubsub: deps.pubsub }, userId, orgId, row.id, agentId, undefined, {
    queue: true,
  });
  await tellReceived(deps, userId, orgId, row, agentId).catch((error) =>
    deps.log?.warn("approval portal: the agent couldn't say it got the task", {
      task: row.id,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  return true;
}

/** The agent's line to the person, in their conversation with it: it got the task, and it is on it or in line. */
async function tellReceived(
  deps: PortalTaskDeps,
  userId: string,
  orgId: string,
  task: { id: string; number: number; title: string },
  agentId: string,
) {
  const pubsub = deps.pubsub;
  if (!pubsub) return;
  const [person] = await deps.db.select({ locale: users.locale }).from(users).where(eq(users.id, userId));
  const work = await portalTaskWork(deps.db, orgId, task.id);
  const dm = await openPersonAgentDm(deps.db, orgId, userId, agentId);
  const message = await insertMessage(deps.db, {
    orgId,
    channelId: dm.id,
    // Written by code as the agent, outside any run: it wakes nobody.
    author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
    body: receivedLine(person?.locale, task, work),
    meta: { issueId: task.id, portalReceived: { state: work?.state ?? "working", place: work?.place ?? null } },
  });
  await publishMessageCreated(pubsub, messageView(message));
  await notifyMessage({ db: deps.db, pubsub }, orgId, message.id).catch(() => undefined);
}

/** A card deleted by someone: its task is canceled, never deleted (its conversation and history stay). */
export async function cancelPortalTask(deps: PortalTaskDeps, actor: IssueActor, orgId: string, cardId: string) {
  const row = await portalTaskOf(deps.db, orgId, cardId);
  if (!row || row.status === "done" || row.status === "canceled") return;
  await updateIssue({ db: deps.db, pubsub: deps.pubsub }, actor, orgId, row.id, { status: "canceled" });
}

type NoticeLocale = "pt-BR" | "en";
const NOTICES: Record<NoticeLocale, Partial<Record<PortalColumn, (title: string) => string>>> = {
  "pt-BR": {
    approval: (t) => `"${t}" subiu para a aprovação do cliente.`,
    adjusting: (t) => `O cliente pediu ajuste em "${t}". O pedido está no cartão da Gestão de projetos.`,
    approved: (t) => `O cliente aprovou "${t}". Já pode ser agendado.`,
    scheduled: (t) => `"${t}" está agendado.`,
    posted: (t) => `"${t}" foi publicado.`,
  },
  en: {
    approval: (t) => `"${t}" went up for the client's approval.`,
    adjusting: (t) => `The client asked for a change on "${t}". The request is on the card in Gestão de projetos.`,
    approved: (t) => `The client approved "${t}". It can be scheduled now.`,
    scheduled: (t) => `"${t}" is scheduled.`,
    posted: (t) => `"${t}" is out.`,
  },
};
/**
 * What a change the client asked for adds to those lines (ADR 9001 §17): its new version going up, what a person who
 * has the post is asked to do, and the post's own address at the portal.
 */
const MANUAL_CHANNEL_WORDS: Record<NoticeLocale, Record<PortalApprovalChannel, string>> = {
  "pt-BR": {
    whatsapp: "WhatsApp",
    email: "e-mail",
    in_person: "presencial",
    phone: "telefone",
    other: "outro canal",
  },
  en: {
    whatsapp: "WhatsApp",
    email: "email",
    in_person: "in person",
    phone: "phone",
    other: "another channel",
  },
};

const MANUAL_NOTICES: Record<
  NoticeLocale,
  Partial<Record<PortalColumn, (title: string, channel?: PortalApprovalChannel | null) => string>>
> = {
  "pt-BR": {
    approval: (t) => `"${t}" foi movido manualmente para aprovação.`,
    adjusting: (t) => `"${t}" foi movido manualmente para ajuste.`,
    approved: (t, ch) =>
      ch
        ? `Aprovação externa registrada para "${t}" via ${MANUAL_CHANNEL_WORDS["pt-BR"][ch]}.`
        : `"${t}" foi aprovado manualmente.`,
    scheduled: (t) => `"${t}" foi movido manualmente para agendado.`,
    posted: (t) => `"${t}" foi marcado como entregue.`,
  },
  en: {
    approval: (t) => `"${t}" was moved manually to approval.`,
    adjusting: (t) => `"${t}" was moved manually to adjustments.`,
    approved: (t, ch) =>
      ch
        ? `External approval recorded for "${t}" via ${MANUAL_CHANNEL_WORDS.en[ch]}.`
        : `"${t}" was approved manually.`,
    scheduled: (t) => `"${t}" was moved manually to scheduled.`,
    posted: (t) => `"${t}" was marked as delivered.`,
  },
};

const VERSION_NOTICES: Record<
  NoticeLocale,
  {
    up: (title: string) => string;
    more: (title: string) => string;
    yours: string;
    /** For a post whose video an editor sends from the task (doug-0012): the task takes the new version. */
    yoursHere: string;
    at: (link: string) => string;
  }
> = {
  "pt-BR": {
    up: (t) => `A nova versão de "${t}" já está no portal, pronta para o cliente aprovar.`,
    more: (t) =>
      `O cliente pediu mais um ajuste em "${t}", antes de a nova versão subir. O pedido está no cartão da Gestão de projetos.`,
    yours: "Quando terminar, suba a nova versão direto no portal.",
    yoursHere: "Quando terminar, mande a nova versão aqui na tarefa, em Enviar vídeo: ela vai direto para o cliente.",
    at: (link) => `Abrir no portal: ${link}`,
  },
  en: {
    up: (t) => `The new version of "${t}" is at the portal, ready for the client to approve.`,
    more: (t) =>
      `The client asked for one more change on "${t}", before the new version went up. The request is on the card in Gestão de projetos.`,
    yours: "When it is done, put the new version up at the portal itself.",
    yoursHere:
      "When it is done, send the new version here on the task, with Send video: it goes straight to the client.",
    at: (link) => `Open at the portal: ${link}`,
  },
};
/** The lines about a post's day, said once each: the day it is for, and the day after when it still isn't up. */
const DATE_NOTICES: Record<NoticeLocale, Record<"today" | "late", (title: string) => string>> = {
  "pt-BR": {
    today: (t) => `"${t}" é para hoje.`,
    late: (t) => `"${t}" era para ontem e ainda não subiu para aprovação.`,
  },
  en: {
    today: (t) => `"${t}" is for today.`,
    late: (t) => `"${t}" was for yesterday and hasn't gone up for approval yet.`,
  },
};
/** What the assistant is told in its owner's conversation with it about the posts nobody has. */
const UNOWNED: Record<
  NoticeLocale,
  { head: string; why: Record<"adjusting" | "today" | "late", string>; held: (name: string) => string }
> = {
  "pt-BR": {
    head: "Aviso automático da Gestão de projetos: estes posts estão sem responsável. Passe cada um para quem deve fazer.",
    why: { adjusting: "o cliente pediu ajuste", today: "é para hoje", late: "era para ontem" },
    held: (name) => `; na Gestão está com ${name}, que não está neste workspace`,
  },
  en: {
    head: "Automatic notice from Gestão de projetos: nobody has these posts. Hand each to whoever should make it.",
    why: { adjusting: "the client asked for a change", today: "it is for today", late: "it was for yesterday" },
    held: (name) => `; in Gestão ${name} has it, who isn't in this workspace`,
  },
};
const localeOf = (locale: string | null | undefined): NoticeLocale =>
  locale?.toLowerCase().startsWith("pt") ? "pt-BR" : "en";

interface Unowned {
  number: number;
  title: string;
  client: string;
  kind: string | null;
  why: "adjusting" | "today" | "late";
  /** Who the portal says has it, when nobody of the workspace answers to that name. */
  holder?: string | null;
}

/**
 * Posts nobody has, given to the workspace's assistant to hand on (ADR 9001 §12): one notice in its owner's own
 * conversation with it (`tellAssistant`), the only place it may assign a task. The assistant decides who (the one
 * judgment here that isn't a rule); nothing a client wrote goes in the notice.
 */
async function askAssistant(deps: PortalTaskDeps, orgId: string, who: Writers, unowned: Unowned[]) {
  if (unowned.length === 0 || !who.rightHand || !deps.pubsub) return;
  const words = UNOWNED[localeOf(who.locale)];
  const listed = unowned.slice(0, 20);
  const body = [
    words.head,
    ...listed.map(
      (u) =>
        `- #${u.number} "${u.title.slice(0, 120)}" (${u.client}${u.kind ? `, ${u.kind}` : ""}): ${words.why[u.why]}${
          u.holder ? words.held(u.holder) : ""
        }`,
    ),
  ].join("\n");
  await tellAssistant(deps, orgId, { owner: who.owner, rightHand: who.rightHand }, body, {
    portalUnowned: listed.map((u) => u.number),
  });
}

/**
 * What the server found watching the board, told to the assistant where its owner talks with it: a notice only it
 * reads, never a message in the owner's name (they typed nothing, and it would read as their answer to whatever the
 * assistant asked them). The run it wakes works for the owner; it speaks to them only when something needs them.
 */
async function tellAssistant(
  deps: PortalTaskDeps,
  orgId: string,
  who: { owner: string; rightHand: string },
  text: string,
  meta: Record<string, unknown>,
) {
  const delivered = await deps.db.transaction(async (tx) => {
    const dm = await openPersonAgentDm(tx, orgId, who.owner, who.rightHand);
    return deliverNotice(tx, {
      orgId,
      agentId: who.rightHand,
      channelId: dm.id,
      threadId: null,
      hop: 0,
      stretchId: null,
      notice: { kind: "portal_watch", text, refs: { personId: who.owner, relayed: "1" } },
      // Without its @handles: the stored words never mention, and so never start, an agent.
      body: text.replaceAll("@", ""),
      trigger: "dm",
      readOutside: true,
      meta,
    });
  });
  await publishDelivery(deps.pubsub, delivered).catch(() => {});
}

/**
 * The stages a client's group hears about: what the client did, and the post going out. A new version going up after
 * a change the client asked for is said there too (`redone`).
 */
const GROUP_STAGES: PortalColumn[] = ["adjusting", "approved", "posted"];

/** Matches a client id against a preloaded list of open org channels. */
function matchClientChannel(rows: { id: string; name: string; displayName: string | null }[], client: string) {
  const norm = (text: string | null) =>
    (text ?? "")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  const wanted = norm(client);
  if (!wanted) return null;
  const hit = rows.filter((row) => norm(row.name).includes(wanted) || norm(row.displayName).includes(wanted));
  // The shortest name is the client's own group rather than one that only mentions it.
  return hit.sort((a, b) => a.name.length - b.name.length)[0] ?? null;
}

/** The client's group: the open channel whose name carries the client's id (`acme` → `#acme`, `#clientes-acme`). */
async function clientChannel(db: Database, orgId: string, client: string) {
  const rows = await db
    .select({ id: channels.id, name: channels.name, displayName: channels.displayName })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.kind, "channel"), isNull(channels.archivedAt)));
  return matchClientChannel(rows, client);
}

/** The head of a card's conversation in its client's group. */
const CARD_THREAD_HEAD: Record<NoticeLocale, (title: string, number: number | null) => string> = {
  "pt-BR": (t, n) => (n === null ? `Cartão "${t}"` : `Tarefa #${n} · "${t}"`),
  en: (t, n) => (n === null ? `Card "${t}"` : `Task #${n} · "${t}"`),
};

/**
 * A card's conversation in its client's group (ADR 9001, addendum 2026-12-10): what a person asks about a card from
 * Gestão de projetos is said there, one thread per card, so the client's group keeps every request and what was done,
 * to open again. Made on first use, its root written by code in the asker's name (it starts no run); found again by
 * `meta.portalCardThread` or by the task holding it. When the card's task has no conversation yet, the thread becomes
 * it (ADR doug-0018), so the work on the task is said there too. Null when the client has no group the person reads:
 * the app then asks in the agent's DM, as before.
 */
export async function portalCardThread(
  deps: PortalTaskDeps,
  userId: string,
  orgId: string,
  card: { id: string; client: string; title: string },
): Promise<{ channelId: string; rootId: string; created: boolean } | null> {
  const { db, pubsub } = deps;
  const group = await clientChannel(db, orgId, card.client);
  if (!group) return null;
  const reads = await requireChannelAccess(db, userId, orgId, group.id).then(
    () => true,
    () => false,
  );
  if (!reads) return null;
  const task = await portalTaskOf(db, orgId, card.id);
  if (task?.threadChannelId === group.id && task.threadRootId) {
    return { channelId: group.id, rootId: task.threadRootId, created: false };
  }
  const [kept] = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.orgId, orgId),
        eq(schema.messages.channelId, group.id),
        isNull(schema.messages.threadId),
        isNull(schema.messages.deletedAt),
        sql`${schema.messages.meta}->'portalCardThread'->>'cardId' = ${card.id}`,
      ),
    )
    .limit(1);
  if (kept) return { channelId: group.id, rootId: kept.id, created: false };
  const [person] = await db.select({ locale: users.locale }).from(users).where(eq(users.id, userId));
  const head = CARD_THREAD_HEAD[localeOf(person?.locale)](card.title.slice(0, 200), task?.number ?? null);
  const root = await insertMessage(db, {
    orgId,
    channelId: group.id,
    author: { type: "person", userId },
    body: head,
    origin: "portal",
    meta: { portalCardThread: { client: card.client, cardId: card.id } },
  });
  if (task) await linkTaskThread(db, task.id, { channelId: group.id, rootId: root.id }).catch(() => null);
  if (pubsub) await publishMessageCreated(pubsub, messageView(root));
  return { channelId: group.id, rootId: root.id, created: true };
}

/**
 * What follows a stage that changed at the portal, all of it written by code (ADR 9001 §11): a line in the task's
 * conversation for whoever follows it, the same line in the client's group, and the agent that has the task started
 * again when the client asked for a change. The client's own words are never copied: they stay on the card, where an
 * agent reads them as outside text.
 */
export async function announcePortalStages(deps: PortalTaskDeps, orgId: string, changes: PortalStageChange[]) {
  const { db, pubsub } = deps;
  if (changes.length === 0 || !pubsub) return;
  const who = await writers(db, orgId);
  if (!who) return;
  const locale = localeOf(who.locale);

  // Hoist per-org channel, member handle, video review, and active routine checks outside the per-change loop.
  const personAssigneeIds = [
    ...new Set(changes.flatMap((c) => (c.to === "adjusting" && c.assignee?.type === "person" ? [c.assignee.id] : []))),
  ];
  const personAdjustingIssueIds = [
    ...new Set(changes.flatMap((c) => (c.to === "adjusting" && c.assignee?.type === "person" ? [c.issueId] : []))),
  ];
  const needsGroupChannel = Boolean(
    who.rightHand &&
      changes.some((c) => (!c.manual && c.from === "adjusting" && c.to === "approval") || GROUP_STAGES.includes(c.to)),
  );
  const needsRoutineCheck = changes.some((c) => c.to === "adjusting" || c.to === "approved");

  const [orgChannels, handleRows, reviewRows, routineRows] = await Promise.all([
    needsGroupChannel
      ? db
          .select({ id: channels.id, name: channels.name, displayName: channels.displayName })
          .from(channels)
          .where(and(eq(channels.orgId, orgId), eq(channels.kind, "channel"), isNull(channels.archivedAt)))
      : Promise.resolve([]),
    who.rightHand && personAssigneeIds.length > 0
      ? db
          .select({ userId: organizationMembers.userId, handle: organizationMembers.handle })
          .from(organizationMembers)
          .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, personAssigneeIds)))
      : Promise.resolve([]),
    who.rightHand && personAdjustingIssueIds.length > 0
      ? db
          .selectDistinct({ taskId: videoReviews.taskId })
          .from(videoReviews)
          .where(
            and(
              eq(videoReviews.orgId, orgId),
              eq(videoReviews.medium, "video"),
              inArray(videoReviews.taskId, personAdjustingIssueIds),
            ),
          )
      : Promise.resolve([]),
    needsRoutineCheck
      ? db
          .select({ event: routines.event })
          .from(routines)
          .where(
            and(
              eq(routines.orgId, orgId),
              eq(routines.active, true),
              isNull(routines.deletedAt),
              eq(routines.triggerType, "event"),
              inArray(routines.event, ["portal.post_approved", "portal.adjust_requested"]),
            ),
          )
      : Promise.resolve([]),
  ]);

  const handleByUser = new Map(handleRows.map((r) => [r.userId, r.handle ? `@${r.handle} ` : ""]));
  const reviewedTasks = new Set(reviewRows.map((r) => r.taskId).filter((id): id is string => Boolean(id)));
  const activeRoutineEvents = new Set(routineRows.map((r) => r.event).filter((e): e is string => Boolean(e)));
  const groupByClient = new Map<string, { id: string; name: string; displayName: string | null } | null>();
  const groupFor = (client: string) => {
    if (!groupByClient.has(client)) groupByClient.set(client, matchClientChannel(orgChannels, client));
    return groupByClient.get(client) ?? null;
  };

  const unowned: Unowned[] = [];
  const adjustingIssueIds: string[] = [];
  for (const change of changes) {
    try {
      const words = VERSION_NOTICES[locale];
      // Back with the client after a change they asked for: the new version is up, whoever put it there.
      const redone = !change.manual && change.from === "adjusting" && change.to === "approval";
      const more = !change.manual && change.from === "adjusting" && change.to === "adjusting";
      const line = change.manual
        ? MANUAL_NOTICES[locale][change.to]?.(change.title, change.approvalChannel)
        : redone
          ? words.up(change.title)
          : more
            ? words.more(change.title)
            : NOTICES[locale][change.to]?.(change.title);
      const at = change.link ? ` ${words.at(change.link)}` : "";
      if (line && who.rightHand) {
        // A person who has it is named, so the line reaches them wherever they are, and told where the new version
        // goes: the portal itself takes it from them.
        const to = change.to === "adjusting" && change.assignee?.type === "person" ? change.assignee.id : null;
        const name = to ? (handleByUser.get(to) ?? "") : "";
        const here = to ? reviewedTasks.has(change.issueId) : false;
        const portalHint = to && !change.manual ? ` ${here ? words.yoursHere : words.yours}` : "";
        const said = await commentIssue(
          { db, pubsub },
          who.script,
          orgId,
          change.issueId,
          `${name}${line}${portalHint}${at}`,
        );
        await notifyMessage({ db, pubsub }, orgId, said.id).catch(() => {});
        const group = redone || GROUP_STAGES.includes(change.to) ? groupFor(change.client) : null;
        if (group) {
          const message = await insertMessage(db, {
            orgId,
            channelId: group.id,
            author: { type: "agent", agentId: who.rightHand, runId: null, hop: 1, stretchId: null },
            body: `${line}${at}`,
            meta: { portalNotice: { client: change.client, cardId: change.cardId, stage: change.to } },
          });
          await publishMessageCreated(pubsub, messageView(message));
        }
      }
      if (change.to === "adjusting" || change.to === "approved") {
        const eventName = change.to === "approved" ? "portal.post_approved" : "portal.adjust_requested";
        if (activeRoutineEvents.has(eventName)) {
          await fireRoutineEvent(
            { db },
            orgId,
            eventName,
            {
              summary:
                change.to === "approved"
                  ? `Portal card "${change.title}" approved by client ${change.client} (task #${change.number})`
                  : `Client ${change.client} requested adjustments on "${change.title}" (task #${change.number})`,
              client: change.client,
              cardId: change.cardId,
              issueId: change.issueId,
              number: change.number,
              stage: change.to,
            },
            {
              dedupeKey: `${eventName}:card:${change.client}:${change.cardId}`,
            },
          ).catch(() => 0);
        }
      }
      if (change.to === "adjusting") {
        // Since when the client waits: what `watchPortalAdjustments` reads.
        adjustingIssueIds.push(change.issueId);
        // The agent that has it starts on the change at once; a post nobody has goes to the assistant to hand on.
        if (change.assignee?.type === "agent") {
          await askAgentToImplement({ db, pubsub }, who.owner, orgId, change.issueId, change.assignee.id, undefined, {
            automatic: { type: "agent", id: who.rightHand ?? change.assignee.id },
          });
        } else if (!change.assignee) {
          unowned.push({ ...change, why: "adjusting" });
        }
      }
    } catch (error) {
      deps.log?.warn("approval portal: a stage's notice could not be written", {
        card: change.cardId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (adjustingIssueIds.length > 0) {
    const askedPatch = JSON.stringify({ asked: { at: new Date().toISOString() } });
    await db
      .update(issues)
      .set({ source: sql`${issues.source} || ${askedPatch}::jsonb` })
      .where(inArray(issues.id, [...new Set(adjustingIssueIds)]));
  }
  await askAssistant(deps, orgId, who, unowned).catch((error: unknown) =>
    deps.log?.warn("approval portal: the assistant could not be told of posts nobody has", {
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

/** `@handle ` of a person, to open a line that is for them; "" when they have none. */
async function mentionOf(db: Database, orgId: string, userId: string) {
  const [row] = await db
    .select({ handle: organizationMembers.handle })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)));
  return row?.handle ? `@${row.handle} ` : "";
}

/** The hour of the day, in the owner's time, from which the day's lines are written. */
const DATES_FROM_HOUR = 8;

/**
 * The posts' days, watched by code (ADR 9001 §12): on the day a post is to be made, and the day after when it still
 * hasn't gone up, the assistant says so once in the task's conversation, naming the person who has it. A post nobody
 * has goes to the assistant to hand on. Older ones are not gone over again: the assistant's own view lists them.
 */
export async function watchPortalDates(deps: PortalTaskDeps, orgId: string, at = new Date()) {
  const { db, pubsub } = deps;
  if (!pubsub) return 0;
  const who = await writers(db, orgId);
  if (!who?.rightHand) return 0;
  const { day, hour } = localDay(await portalZone(db, orgId, who.owner), at);
  if (hour < DATES_FROM_HOUR) return 0;
  const yesterday = shiftDay(day, -1);
  const due: { task: PortalOpenTask; kind: "today" | "late"; key: string }[] = [];
  for (const task of await portalOpenTasks(db, orgId)) {
    if (task.stage !== "todo" && task.stage !== "doing") continue;
    const kind = task.due === day ? "today" : task.due === yesterday ? "late" : null;
    if (!kind) continue;
    const key = `${task.due}:${kind}`;
    if (task.nudged !== key) due.push({ task, kind, key });
  }
  if (due.length === 0) return 0;
  const locale = localeOf(who.locale);
  const unowned: Unowned[] = [];
  let said = 0;
  // Who is at work on a post right now: the day of a post an agent is already making isn't news (below).
  const working = await portalAgentWork(db, orgId);
  for (const { task, kind, key } of due) {
    try {
      // Marked first: a line that fails is skipped, never said twice.
      await db
        .update(issues)
        .set({ source: sql`${issues.source} || ${JSON.stringify({ nudged: key })}::jsonb` })
        .where(eq(issues.id, task.id));
      // "It is for today", said while an agent is already making the post, is only a line from the assistant in the middle
      // of the agent's own conversation, read as the agent's first answer: its brief carries the day and people see it at
      // work (docs/adr/doug-0107-portal-task-starts-producing.md). "It was for yesterday" is still said to everyone.
      if (kind === "today" && task.assignee?.type === "agent" && working.get(task.id)?.state === "working") continue;
      const name = task.assignee?.type === "person" ? await mentionOf(db, orgId, task.assignee.id) : "";
      const line = `${name}${DATE_NOTICES[locale][kind](task.title)}`;
      const message = await commentIssue({ db, pubsub }, who.script, orgId, task.id, line);
      await notifyMessage({ db, pubsub }, orgId, message.id).catch(() => {});
      if (!task.assignee) unowned.push({ ...task, why: kind });
      said++;
    } catch (error) {
      deps.log?.warn("approval portal: a post's day could not be said", {
        card: task.cardId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await askAssistant(deps, orgId, who, unowned).catch((error: unknown) =>
    deps.log?.warn("approval portal: the assistant could not be told of posts nobody has", {
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  return said;
}

/** How long a change a client asked for may wait for its new version before the assistant is told to look. */
export const PORTAL_ADJUST_STALL_MS = 2 * 60 * 60_000;

const STALLED: Record<NoticeLocale, { head: string; held: (name: string) => string; nobody: string }> = {
  "pt-BR": {
    head: "Aviso automático da Gestão de projetos: o cliente pediu ajuste nestes posts há mais de 2 horas e a nova versão ainda não subiu. Veja o que travou com quem está com cada um e destrave.",
    held: (name) => `está com ${name}`,
    nobody: "sem responsável",
  },
  en: {
    head: "Automatic notice from Gestão de projetos: the client asked for a change on these posts over 2 hours ago and the new version isn't up yet. See what is holding each with whoever has it and get it moving.",
    held: (name) => `${name} has it`,
    nobody: "nobody has it",
  },
};

/**
 * The changes clients asked for, watched by code (ADR 9001 §17): the loop needs nobody while it runs, so the
 * assistant is the one who looks when it doesn't. A post still waiting for its new version two hours after the
 * client asked is told to the assistant once, in its owner's own conversation with it, with who has it; what to do
 * about it is the assistant's judgment. Nothing the client wrote goes in the message.
 */
export async function watchPortalAdjustments(deps: PortalTaskDeps, orgId: string, at = new Date()) {
  const { db, pubsub } = deps;
  if (!pubsub) return 0;
  const who = await writers(db, orgId);
  if (!who?.rightHand) return 0;
  const { hour } = localDay(await portalZone(db, orgId, who.owner), at);
  if (hour < DATES_FROM_HOUR) return 0;
  const stalled = (await portalOpenTasks(db, orgId))
    .filter(
      (task) =>
        task.stage === "adjusting" &&
        task.asked &&
        !task.asked.told &&
        at.getTime() - Date.parse(task.asked.at) >= PORTAL_ADJUST_STALL_MS,
    )
    .slice(0, 20);
  if (stalled.length === 0) return 0;
  // Marked first: a message that fails is skipped, never sent twice.
  await db
    .update(issues)
    .set({ source: sql`jsonb_set(${issues.source}, '{asked,told}', 'true'::jsonb)` })
    .where(
      inArray(
        issues.id,
        stalled.map((task) => task.id),
      ),
    );
  const names = await portalAssigneeNames(db, orgId, stalled);
  const words = STALLED[localeOf(who.locale)];
  const body = [
    words.head,
    ...stalled.map(
      (task) =>
        `- #${task.number} "${task.title.slice(0, 120)}" (${task.client}${task.kind ? `, ${task.kind}` : ""}): ${
          task.assignee ? words.held(names.get(task.assignee.id) ?? "?") : words.nobody
        }`,
    ),
  ].join("\n");
  await tellAssistant(deps, orgId, { owner: who.owner, rightHand: who.rightHand }, body, {
    portalStalled: stalled.map((task) => task.number),
  });
  return stalled.length;
}

/**
 * One tick of the portal's worker: bring every workspace's cards and tasks in step, then say what changed at the
 * portal's side. Null when no workspace has anything on its board (`portalsToStep`). One workspace's portal failing
 * (a bridge that doesn't answer) never keeps the others' from being read: the failure is told once they all were.
 */
export async function portalTasksTick(deps: PortalTaskDeps, source: PortalProvider): Promise<PortalSyncResult | null> {
  const portals = await portalsToStep(deps.db, source);
  let all: PortalSyncResult | null = null;
  const failures: unknown[] = [];
  for (const { orgId, portal } of portals) {
    try {
      const one = await tickOf(deps, portal, orgId);
      all = all
        ? {
            created: all.created + one.created,
            toTasks: all.toTasks + one.toTasks,
            toCards: all.toCards + one.toCards,
            changes: [...all.changes, ...one.changes],
          }
        : one;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  return all;
}

function tickOf(deps: PortalTaskDeps, portal: ApprovalPortal, orgId: string): Promise<PortalSyncResult> {
  // One tick at a time in a process: the worker's and the one the bridge asks for never say the same thing twice.
  const tick = ticks.then(async () => {
    const result = await syncPortalTasks(deps, portal, orgId);
    await announcePortalStages(deps, orgId, result.changes);
    // What the client wrote at the portal on an editor's post comes into its review, at the second they marked. The
    // posts are read once, already narrowed to the ones an editor's delivery named (the only ones either step looks
    // at), so a workspace with hundreds of posts reads a handful inside the tick instead of every one of them. A
    // workspace with no post under an editor's review is not even read: `items()` is the portal's whole list, and
    // every twenty seconds for nothing.
    const reviewing = await editorPosts(deps.db, orgId);
    if (reviewing.size > 0) {
      await portal
        .items()
        .then(async (all) => {
          const items = all.filter((item) => reviewing.has(`${item.client}/${item.id}`));
          // Each editor's post keeps where it stands with the client: a task may have several (doug-0012 §13).
          await syncEditorStages(deps.db, orgId, items);
          return bringClientNotes(deps.db, orgId, items);
        })
        .catch((error: unknown) =>
          deps.log?.warn("approval portal: the client's notes could not be brought to the reviews", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    }
    // A post the client approved: an editor's original is kept as the final and backed up (doug-0012).
    await queueEditorFinals(deps.db, orgId).catch((error: unknown) =>
      deps.log?.warn("approval portal: the finals of approved posts could not be queued", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    await watchPortalDates(deps, orgId).catch((error: unknown) =>
      deps.log?.warn("approval portal: the posts' days could not be watched", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    await watchPortalAdjustments(deps, orgId).catch((error: unknown) =>
      deps.log?.warn("approval portal: the changes clients wait on could not be watched", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return result;
  });
  ticks = tick.catch(() => {});
  return tick;
}

let ticks: Promise<unknown> = Promise.resolve();
/** The ticks asked for and not started yet: a workspace's, or every one's (""). */
const asked = new Set<string>();

/**
 * Wall-clock timestamp (epoch ms) of the latest portal change on a card or its post, normalizing Unix seconds
 * (embedded portal), epoch ms (bridge adapter), and ISO strings (`PortalItem.updatedAt`). Returns null for fake
 * monotonic counters or absent timestamps.
 */
function portalEventTimestampMs(card: PortalCard, post: PortalItem | undefined): number | null {
  if (post?.updatedAt) {
    const parsed = Date.parse(post.updatedAt);
    if (Number.isFinite(parsed) && parsed > 1_000_000_000_000) return parsed;
  }
  if (typeof card.updatedAt === "number" && Number.isFinite(card.updatedAt)) {
    if (card.updatedAt > 1_000_000_000_000) return card.updatedAt;
    if (card.updatedAt > 1_000_000_000) return card.updatedAt * 1000;
  }
  return null;
}

/**
 * Immediate best-effort sync after a portal action (send, new version, client decision, approve, schedule, publish):
 * updates the matching card's task right away instead of waiting for the next 20s tick, and announces any stage change.
 */
export async function syncPortalTaskForItem(
  deps: PortalTaskDeps,
  portal: ApprovalPortal,
  orgId: string,
  ref: { cardId?: string; client?: string; itemId?: string },
): Promise<PortalSyncResult | null> {
  try {
    let cardId = ref.cardId;
    if (!cardId && ref.client && ref.itemId) {
      const cards = await portal.cards(ref.client).catch(() => []);
      cardId = cards.find((c) => c.item === ref.itemId)?.id;
    }
    if (!cardId) {
      stepSoon(deps, orgId, () => tickOf(deps, portal, orgId));
      return null;
    }
    const result = await syncPortalTasks(deps, portal, orgId, { cardId });
    if (result.changes.length > 0) await announcePortalStages(deps, orgId, result.changes);
    return result;
  } catch (error) {
    deps.log?.warn("approval portal: immediate task sync failed", {
      cardId: ref.cardId,
      client: ref.client,
      itemId: ref.itemId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export interface PortalTaskBackfillChange {
  issueId: string;
  number: number;
  client: string;
  cardId: string;
  from: IssueStatus;
  to: IssueStatus;
  reason: PortalTaskSyncReason;
}

export interface PortalTaskBackfillReport {
  orgId: string;
  dryRun: boolean;
  scanned: number;
  wouldChange: number;
  changed: number;
  skipped: Record<string, number>;
  byTransition: Record<string, number>;
  changes: PortalTaskBackfillChange[];
}

/**
 * One-off, idempotent backfill pass that reconciles existing portal-linked tasks against their current portal/review
 * state using `derivePortalTaskTransition` (docs/adr/doug-0102-portal-task-status-sync.md).
 *
 * Always computes and logs dry-run counts first; when `dryRun` is false, applies each change via `updateIssue`
 * (recording `issue_activity` with `auto: true` and `audit_log` `issue.status_auto_changed`) and updates `source.synced`
 * so historical posts never spam duplicate stage notifications on the next periodic tick.
 */
export async function backfillPortalTaskStatuses(
  deps: PortalTaskDeps,
  portal: ApprovalPortal,
  orgId: string,
  options: { dryRun?: boolean; nowMs?: number } = {},
): Promise<PortalTaskBackfillReport> {
  const dryRun = options.dryRun === true;
  const nowMs = options.nowMs ?? Date.now();
  const { db } = deps;
  const report: PortalTaskBackfillReport = {
    orgId,
    dryRun,
    scanned: 0,
    wouldChange: 0,
    changed: 0,
    skipped: {},
    byTransition: {},
    changes: [],
  };
  const who = await writers(db, orgId);
  if (!who) return report;

  const [allCards, allItems, rows] = await Promise.all([
    portal.cards(),
    portal.items(),
    db
      .select()
      .from(issues)
      .where(and(eq(issues.orgId, orgId), sql`${issues.source}->>'type' = 'portal'`)),
  ]);
  if (rows.length === 0) return report;

  const items = new Map(allItems.map((item) => [`${item.client}/${item.id}`, item]));
  const cardsById = new Map(allCards.map((card) => [card.id, card]));
  const [reviews, workflows, manualChanges] = await Promise.all([
    cardReviews(db, orgId, allCards),
    cardWorkflowsOf(db, orgId, allCards),
    lastManualStatusChangesAt(
      db,
      orgId,
      rows.map((r) => r.id),
    ),
  ]);

  const planned: {
    row: IssueRow;
    card: PortalCard;
    post: PortalItem | undefined;
    stage: PortalColumn;
    reviewNow: CardReviewStatus | null;
    change: PortalTaskBackfillChange;
  }[] = [];

  for (const row of rows) {
    const source = row.source as { cardId?: string; client?: string };
    const card = source.cardId ? cardsById.get(source.cardId) : undefined;
    if (!card) continue;
    report.scanned++;
    const workflow = workflows.get(card.id) ?? null;
    const stage = stageOf(card, items, workflow);
    const post = card.item ? items.get(`${card.client}/${card.item}`) : undefined;
    const reviewNow = card.item || card.done ? null : (reviews.get(card.id)?.status ?? null);
    let trigger: PortalTaskTrigger;
    if (card.finance) trigger = { kind: "portal_stage", stage, finance: true };
    else if (card.material) trigger = { kind: "portal_stage", stage, material: true };
    else if (card.item || card.done || workflow) {
      trigger = {
        kind: "portal_stage",
        stage,
        postStatus: post?.status ?? null,
        cardDone: card.done && !card.item,
      };
    } else if (reviewNow) {
      trigger = { kind: "team_review", reviewStatus: reviewNow };
    } else {
      trigger = { kind: "portal_stage", stage };
    }

    const transition = derivePortalTaskTransition({
      currentStatus: row.status,
      trigger,
      nowMs,
      lastManualStatusChangeAtMs: manualChanges.get(row.id) ?? null,
      eventAtMs: portalEventTimestampMs(card, post),
    });

    if (!transition.changed) {
      const key = transition.skipped ?? "unchanged";
      report.skipped[key] = (report.skipped[key] ?? 0) + 1;
      continue;
    }

    const bucket = `${transition.fromStatus}->${transition.nextStatus} (${transition.reason})`;
    report.byTransition[bucket] = (report.byTransition[bucket] ?? 0) + 1;
    const change: PortalTaskBackfillChange = {
      issueId: row.id,
      number: row.number,
      client: card.client,
      cardId: card.id,
      from: transition.fromStatus,
      to: transition.nextStatus,
      reason: transition.reason,
    };
    report.changes.push(change);
    planned.push({ row, card, post, stage, reviewNow, change });
  }

  report.wouldChange = planned.length;
  deps.log?.info?.("approval portal: task status backfill dry-run", {
    orgId,
    dryRun,
    scanned: report.scanned,
    wouldChange: report.wouldChange,
    byTransition: report.byTransition,
    skipped: report.skipped,
  });

  if (dryRun || planned.length === 0) return report;

  for (const item of planned) {
    try {
      await updateIssue({ db, pubsub: deps.pubsub }, who.script, orgId, item.row.id, {
        status: item.change.to,
        autoStatus: {
          reason: item.change.reason,
          details: {
            backfill: true,
            client: item.card.client,
            cardId: item.card.id,
            stage: item.stage,
            ...(item.post ? { itemId: item.post.id, postStatus: item.post.status } : {}),
            ...(item.reviewNow ? { reviewStatus: item.reviewNow } : {}),
          },
        },
      });
      const fresh = (await reload(db, item.row.id)) ?? item.row;
      if (item.card.material) {
        await db
          .update(issues)
          .set({ source: { ...(fresh.source as PortalSource), shelved: true } })
          .where(eq(issues.id, fresh.id));
      } else {
        await saveSynced(
          db,
          fresh,
          item.card.client,
          item.card.id,
          {
            card: cardSide(item.card, item.stage, item.post?.lastNote?.at),
            issue: issueSide(await withLeadOf(db, fresh)),
          },
          item.reviewNow,
        );
      }
      report.changed++;
    } catch (error) {
      deps.log?.warn("approval portal: backfill could not update a task status", {
        issueId: item.row.id,
        cardId: item.card.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  deps.log?.info?.("approval portal: task status backfill applied", {
    orgId,
    scanned: report.scanned,
    changed: report.changed,
    byTransition: report.byTransition,
  });
  return report;
}

/**
 * Startup backfill helper for `workers.ts`: runs `backfillPortalTaskStatuses` safely and idempotently once after boot,
 * in each workspace with something on its board.
 */
export async function backfillPortalTaskStatusesOnce(
  deps: PortalTaskDeps,
  source: PortalProvider,
): Promise<PortalTaskBackfillReport[]> {
  const reports: PortalTaskBackfillReport[] = [];
  for (const { orgId, portal } of await portalsToStep(deps.db, source)) {
    try {
      reports.push(await backfillPortalTaskStatuses(deps, portal, orgId, { dryRun: false }));
    } catch (error) {
      deps.log?.warn("approval portal: task status backfill failed", { orgId, error: String(error) });
    }
  }
  return reports;
}

/**
 * The bridge saw something change at the portal (ADR 9001 §12): one tick now, in place of waiting for the worker's.
 * Calls that come while one already waits are that same tick.
 */
export function portalTasksNow(deps: PortalTaskDeps, source: PortalProvider, after?: () => void) {
  stepSoon(deps, "", () => portalTasksTick(deps, source), after);
}

function stepSoon(deps: PortalTaskDeps, key: string, step: () => Promise<unknown>, after?: () => void) {
  if (asked.has(key)) return;
  asked.add(key);
  void ticks
    .then(() => {
      asked.delete(key);
      return step();
    })
    .then(() => after?.())
    .catch((error: unknown) =>
      deps.log?.warn("approval portal: the tick the bridge asked for failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
}
