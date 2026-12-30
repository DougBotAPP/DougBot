import { contentWords, type PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  type Executor,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNull,
  lt,
  or,
  rowsOf,
  schema,
  sql,
  textArray,
} from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { diffLines as compareLines, diffBounds } from "@dougbot/ui/diff";
import { plainLine } from "@dougbot/ui/markdown";
import { getAgent } from "./agents";
import { ARTIFACT_TRASH_DAYS } from "./artifacts";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { caches } from "./cache";
import { requireChannelAccess } from "./channels";
import { memoryFocus } from "./context/memory-focus";
import { redactForReview } from "./context/memory-review-prompt";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishOrgEvent } from "./events";
import { cutText, cutTextEnd } from "./format";
import { groupBy } from "./groups";
import { getMessage } from "./messages";
import { can, type Membership, requireActiveMembership } from "./organizations";
import { maySql } from "./permissions";
import { enqueueIndex, enqueueIndexes, type SearchDeps, searchVisible } from "./search";
import { registerTable } from "./search-sources";
import { type Audience, adminChannelSql, taskSeenSql } from "./task-access";
import {
  insertWikiLinks,
  linkSlugs,
  pagesBySlug,
  parseWikiLinks,
  syncWikiLinks,
  visibleWikiPageIds,
  wikiLinkRows,
  wikiPageRunVisibleSql,
  wikiPageVisibleSql,
  wikiSlug,
} from "./wiki-links";

const {
  wikiPages,
  wikiFolderAudiences,
  orgRoles,
  organizationMembers,
  organizationMemberRoles,
  wikiPageVersions,
  wikiLinks,
  wikiPageReads,
  users,
  agents,
  messages,
  channels,
  channelMembers,
  issues,
} = schema;

type PageRow = typeof wikiPages.$inferSelect;

/**
 * Who reads or writes: a person, or an agent for a person ("by Theo, at Walter's request"). An agent sees only what
 * that person and whoever reads `channelId` see (`wikiPageRunVisibleSql`), so it can't hand a page to someone it was
 * kept from; with nobody behind it, it sees no page limited to people.
 */
export type WikiActor =
  | { type: "person"; userId: string }
  | { type: "agent"; agentId: string; requestedByUserId: string | null; channelId?: string | null };

export interface WikiDeps {
  db: Database;
  pubsub?: PubSub;
  /** Search over the wiki (else a title/body match). */
  search?: SearchDeps;
}

// Older clients can omit optional fields. The engine always supplies the complete summary.
export type WikiAuthor = Required<AppApi.WikiAuthor>;
export type WikiAudience = AppApi.WikiAudience;
export type WikiEditors = Pick<AppApi.WikiFolderAudience, "editors" | "agentEditorIds">;
export type WikiFolderAudience = AppApi.WikiFolderAudience;
export interface WikiPageSummary extends Required<AppApi.WikiPageSummary> {
  updatedBy: WikiAuthor;
}

/** Who a DM is with for its reader (`a:<agentId>|u:<userId>`, sorted): its agent, else the other person. */
function dmOther(dmKey: string | null, viewer: string): { type: "agent" | "person"; id: string } | null {
  const parts = (dmKey ?? "").split("|");
  const agent = parts.find((p) => p.startsWith("a:"));
  if (agent) return { type: "agent", id: agent.slice(2) };
  const other = parts.find((p) => p.startsWith("u:") && p.slice(2) !== viewer);
  return other ? { type: "person", id: other.slice(2) } : null;
}

export type WikiBacklink = Required<AppApi.WikiBacklink>;

export interface WikiPageView extends WikiPageSummary {
  body: string;
  createdAt: string;
  createdBy: WikiAuthor;
  /** Everyone who wrote it, most recent first. */
  authors: WikiAuthor[];
  backlinks: WikiBacklink[];
  /** Its own `[[…]]` links, resolved. */
  links: { target: string; slug: string; title: string | null; exists: boolean }[];
  source: WikiSource | null;
  /** Agents that used the page in the last 7 days. */
  reads: WikiPageReads;
  /** The audience of the closest limited folder: this page can only be narrower. */
  folderAudience: WikiFolderAudience | null;
  /** Whether the editors' list lets this reader edit it (a locked page or a missing `edit_wiki` still stops them). */
  canEdit: boolean;
}

/** Where a page came from. An import keeps its attachments: file name → Drive artifact id. */
export type WikiSource = { type: string; id: string; channelId?: string; attachments?: Record<string, string> };

export interface WikiPageReads extends AppApi.WikiAgentReads {
  /** The latest use; the channel only when it is a public channel. */
  last: { agentId: string; channelId: string | null; channelName: string | null; at: string } | null;
}

export interface WikiVersionView extends AppApi.WikiVersion {
  author: WikiAuthor;
  title: string;
}

export const WIKI_LIMITS = { body: 200_000, title: 200, folder: 200, tags: 20 };

/** Raised when the page moved past the version being edited (409 `version_conflict`). */
export class WikiVersionConflictError extends ConflictError {
  constructor(readonly currentVersion: number) {
    super(
      `Someone edited this page while you were writing (it is now at version ${currentVersion}).`,
      "version_conflict",
    );
  }
}

// ── Normalization ────────────────────────────────────────────────────────────

/**
 * A title whose folder is given apart keeps its slashes ("30/out e 1/nov") as division slashes (∕): a "/" in a title
 * names a folder, in links and in paths, so it would cut the title there.
 */
const keepSlashes = (title: string) => title.replace(/\//g, "\u2215");

function cleanTitle(title: string) {
  const t = cutText(title.replace(/\s+/g, " ").trim(), WIKI_LIMITS.title);
  if (!t) throw new ValidationError("A title is required", "wiki.title_required");
  if (/[[\]|#]/.test(t)) throw new ValidationError("The title can't contain [ ] | or #", "wiki.title_characters");
  return t;
}

/** " Processos / Vendas/ " → "Processos/Vendas". */
export function cleanFolder(folder: string | undefined | null) {
  if (!folder) return "";
  const parts = folder
    .split("/")
    .map((p) => cutText(p.replace(/\s+/g, " ").trim(), 80))
    .filter(Boolean);
  if (parts.length > 8) throw new ValidationError("At most 8 folder levels", "wiki.folder_depth", { max: 8 });
  return cutText(parts.join("/"), WIKI_LIMITS.folder);
}

function cleanTags(tags: string[] | undefined) {
  if (!tags) return undefined;
  return [...new Set(tags.map((t) => cutText(t.trim().replace(/^#/, "").toLowerCase(), 40)).filter(Boolean))].slice(
    0,
    WIKI_LIMITS.tags,
  );
}

function cleanBody(body: string | undefined) {
  const b = body ?? "";
  if (b.length > WIKI_LIMITS.body)
    throw new ValidationError("A page can have up to 200,000 characters", "wiki.body_too_long", { max: 200_000 });
  return b;
}

// ── Access ───────────────────────────────────────────────────────────────────

/** Every member reads; agents of the org read. Returns the person's membership. */
async function requireReader(db: Database, actor: WikiActor, orgId: string): Promise<Membership | null> {
  if (actor.type === "agent") {
    const agent = await getAgent(db, orgId, actor.agentId);
    if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
    return null;
  }
  const membership = await requireActiveMembership(db, actor.userId, orgId);
  return membership;
}

/**
 * Members create and edit; a locked page only admins (never agents). A restricted page only its audience, and an
 * agent only for someone in it: an agent doesn't write a page for a person who can't see it.
 */
async function requireWriter(db: Database, actor: WikiActor, orgId: string, page?: PageRow) {
  const membership = await requireReader(db, actor, orgId);
  if (membership && !can(membership, "edit_wiki")) throw new ForbiddenError();
  if (page?.locked && !(membership && can(membership, "configure"))) {
    throw new ForbiddenError("This page is locked: only admins edit it", "wiki.locked");
  }
  const who = actor.type === "person" ? actor.userId : actor.requestedByUserId;
  if (page && who && !(await sees(db, who, page))) throw noAccess();
  if (page) await requireEditor(db, actor, page);
  return membership;
}

/** An agent edits only on its own list and for a person on theirs, so nobody edits through an agent what they can't. */
async function requireEditor(db: Executor, actor: WikiActor, page: PageRow) {
  const who = actor.type === "person" ? actor.userId : actor.requestedByUserId;
  if ((who && !(await edits(db, who, page))) || (actor.type === "agent" && !agentEdits(actor.agentId, page))) {
    throw new ForbiddenError("Only the people chosen edit this page", "wiki.edit_limited");
  }
}

const noAccess = () => new ForbiddenError("You don't have access to this page", "wiki.no_access");

/** Whether the person `userId` sees `page`. */
async function sees(db: Executor, userId: string, page: Pick<PageRow, "id" | "restricted">) {
  return !page.restricted || (await visibleWikiPageIds(db, userId, [page.id])).has(page.id);
}

/** Whether the agent reads `page`. */
const agentSees = (agentId: string, page: Pick<PageRow, "agentsLimited" | "audienceAgentIds">) =>
  !page.agentsLimited || page.audienceAgentIds.includes(agentId);

/** Whether the person `userId` is on the page's editors, if it has a list. Administrators always are. */
async function edits(
  db: Executor,
  userId: string,
  page: Pick<PageRow, "orgId" | "editorsLimited" | "editorRoleIds" | "editorUserIds">,
) {
  if (!page.editorsLimited || page.editorUserIds.includes(userId)) return true;
  if ((await roleHolders(db, page.orgId, page.editorRoleIds)).has(userId)) return true;
  const [row] = rowsOf<{ yes: boolean | string }>(
    await db.execute(sql`select ${maySql(sql`${page.orgId}::uuid`, sql`${userId}::text`, "administrator")} as yes`),
  );
  return row?.yes === true || row?.yes === "t";
}

/** Whether the agent is on the page's editors, if it has a list. */
const agentEdits = (agentId: string, page: Pick<PageRow, "agentEditorsLimited" | "agentEditorIds">) =>
  !page.agentEditorsLimited || page.agentEditorIds.includes(agentId);

/** The condition that keeps a person or an agent to the pages they see. */
const visibleTo = (actor: WikiActor) =>
  actor.type === "person"
    ? wikiPageVisibleSql(actor.userId)
    : wikiPageRunVisibleSql({
        agentId: actor.agentId,
        personId: actor.requestedByUserId,
        channelId: actor.channelId ?? null,
      });

/**
 * Whether a live page in this org is readable by every workspace member and agent under `wikiPageVisibleSql` and
 * `wikiPageRunVisibleSql`: both predicates short-circuit to true when neither audience flag is set.
 */
const isOpenWikiPage = (page: Pick<PageRow, "restricted" | "agentsLimited">) => !page.restricted && !page.agentsLimited;

/** Of these page ids, the ones `actor` sees. */
async function visibleIds(db: Executor, actor: WikiActor, ids: string[]) {
  if (ids.length === 0) return new Set<string>();
  const rows = await db
    .select({ id: wikiPages.id })
    .from(wikiPages)
    .where(and(inArray(wikiPages.id, [...new Set(ids)]), visibleTo(actor)));
  return new Set(rows.map((r) => r.id));
}

const authorCols = (actor: WikiActor) =>
  actor.type === "person"
    ? { type: "person", id: actor.userId, requestedBy: null }
    : { type: "agent", id: actor.agentId, requestedBy: actor.requestedByUserId };

const auditActor = (actor: WikiActor) =>
  actor.type === "person"
    ? { type: "person" as const, id: actor.userId }
    : { type: "agent" as const, id: actor.agentId };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A live page by id, slug or an earlier slug (or a deleted one with `deleted`), that `actor` sees: a restricted page
 * outside a person's audience is a plain `wiki.no_access`, and for an agent that may not read it the page doesn't exist.
 */
async function findPage(
  db: Executor,
  actor: WikiActor,
  orgId: string,
  ref: string,
  options: { deleted?: boolean } = {},
) {
  const row = await findAnyPage(db, orgId, ref, options);
  if (actor.type === "person" && !(await sees(db, actor.userId, row))) throw noAccess();
  if (actor.type === "agent" && !(await visibleIds(db, actor, [row.id])).has(row.id)) {
    throw new NotFoundError("Page not found", "wiki.page_not_found");
  }
  return row;
}

// ── Folder audiences ─────────────────────────────────────────────────────────

type AudienceCols = Pick<
  PageRow,
  | "restricted"
  | "audienceRoleIds"
  | "audienceUserIds"
  | "agentsLimited"
  | "audienceAgentIds"
  | "editorsLimited"
  | "editorRoleIds"
  | "editorUserIds"
  | "agentEditorsLimited"
  | "agentEditorIds"
>;
type FolderRule = typeof wikiFolderAudiences.$inferSelect;

const OPEN: AudienceCols = {
  restricted: false,
  audienceRoleIds: [],
  audienceUserIds: [],
  agentsLimited: false,
  audienceAgentIds: [],
  editorsLimited: false,
  editorRoleIds: [],
  editorUserIds: [],
  agentEditorsLimited: false,
  agentEditorIds: [],
};

const colsOf = <T extends Record<keyof AudienceCols, unknown>>(a: T): Pick<T, keyof AudienceCols> => ({
  restricted: a.restricted,
  audienceRoleIds: a.audienceRoleIds,
  audienceUserIds: a.audienceUserIds,
  agentsLimited: a.agentsLimited,
  audienceAgentIds: a.audienceAgentIds,
  editorsLimited: a.editorsLimited,
  editorRoleIds: a.editorRoleIds,
  editorUserIds: a.editorUserIds,
  agentEditorsLimited: a.agentEditorsLimited,
  agentEditorIds: a.agentEditorIds,
});

// Both lists have unique ids. Large audiences arrive in different database orders.
function sameSet(a: string[], b: string[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  if (a.length < 24) return a.every((id) => b.includes(id));
  const ids = new Set(b);
  return a.every((id) => ids.has(id));
}

const sameAudience = (a: AudienceCols, b: AudienceCols) =>
  a.restricted === b.restricted &&
  a.agentsLimited === b.agentsLimited &&
  a.editorsLimited === b.editorsLimited &&
  a.agentEditorsLimited === b.agentEditorsLimited &&
  sameSet(a.audienceRoleIds, b.audienceRoleIds) &&
  sameSet(a.audienceUserIds, b.audienceUserIds) &&
  sameSet(a.audienceAgentIds, b.audienceAgentIds) &&
  sameSet(a.editorRoleIds, b.editorRoleIds) &&
  sameSet(a.editorUserIds, b.editorUserIds) &&
  sameSet(a.agentEditorIds, b.agentEditorIds);

/** "A/B/C" → A/B/C, A/B, A, "": the folder and the ones above it, closest first, ending with the wiki's root. */
function folderChain(folder: string) {
  const parts = folder ? folder.split("/") : [];
  return [...parts.map((_, i) => parts.slice(0, parts.length - i).join("/")), ""];
}

const parentFolder = (folder: string) => folder.slice(0, Math.max(0, folder.lastIndexOf("/")));

// A transaction may visit thousands of pages. Reuse its rules by path, keeping
// references so narrowing a parent is visible at the next level.
function folderRules(rows: FolderRule[]) {
  const byPath = new Map(rows.map((r) => [r.folder, r]));
  return (folder: string): FolderRule | null => {
    for (let path = folder; ; path = parentFolder(path)) {
      const match = byPath.get(path);
      if (match || !path) return match ?? null;
    }
  };
}

async function ruleFor(db: Executor, orgId: string, folder: string) {
  const chain = folderChain(folder);
  const rules = await db
    .select()
    .from(wikiFolderAudiences)
    .where(and(eq(wikiFolderAudiences.orgId, orgId), inArray(wikiFolderAudiences.folder, chain)));
  return folderRules(rules)(folder);
}

/** The people holding any of these roles. */
async function roleHolders(db: Executor, orgId: string, roleIds: string[]) {
  if (roleIds.length === 0) return new Set<string>();
  const rows = await db
    .select({ userId: organizationMemberRoles.userId })
    .from(organizationMemberRoles)
    .where(and(eq(organizationMemberRoles.orgId, orgId), inArray(organizationMemberRoles.roleId, roleIds)));
  return new Set(rows.map((r) => r.userId));
}

/** Holders of a rule's roles: for its audience, and for its editors. */
async function heldOf(db: Executor, orgId: string, rule: AudienceCols) {
  const [audience, editors] = await Promise.all([
    roleHolders(db, orgId, rule.audienceRoleIds),
    roleHolders(db, orgId, rule.editorRoleIds),
  ]);
  return { audience, editors };
}

function commonIds(ids: string[], allowed: string[], held?: Set<string>) {
  if (!ids.length) return ids;
  const keep = new Set(allowed);
  return ids.filter((id) => keep.has(id) || held?.has(id));
}

/** The folder limits each of the four lists independently. A named person
 * can also belong through one of the folder's roles. */
function clampTo(
  a: AudienceCols,
  rule: AudienceCols,
  held: { audience: Set<string>; editors: Set<string> },
): AudienceCols {
  const keep = (limited: boolean, capped: boolean, ids: string[], allowed: string[], members?: Set<string>) =>
    !capped ? ids : !limited ? allowed : commonIds(ids, allowed, members);
  return {
    restricted: a.restricted || rule.restricted,
    audienceRoleIds: keep(a.restricted, rule.restricted, a.audienceRoleIds, rule.audienceRoleIds),
    audienceUserIds: keep(a.restricted, rule.restricted, a.audienceUserIds, rule.audienceUserIds, held.audience),
    agentsLimited: a.agentsLimited || rule.agentsLimited,
    audienceAgentIds: keep(a.agentsLimited, rule.agentsLimited, a.audienceAgentIds, rule.audienceAgentIds),
    editorsLimited: a.editorsLimited || rule.editorsLimited,
    editorRoleIds: keep(a.editorsLimited, rule.editorsLimited, a.editorRoleIds, rule.editorRoleIds),
    editorUserIds: keep(a.editorsLimited, rule.editorsLimited, a.editorUserIds, rule.editorUserIds, held.editors),
    agentEditorsLimited: a.agentEditorsLimited || rule.agentEditorsLimited,
    agentEditorIds: keep(a.agentEditorsLimited, rule.agentEditorsLimited, a.agentEditorIds, rule.agentEditorIds),
  };
}

const isLimited = (a: AudienceCols) => a.restricted || a.agentsLimited || a.editorsLimited || a.agentEditorsLimited;
const independent = (a: AudienceCols & { audienceFolder?: string | null }) => a.audienceFolder == null && isLimited(a);

/** The audience of a page landing in `folder`: what it had, kept inside the closest limited folder. */
async function placement(
  tx: Executor,
  orgId: string,
  folder: string,
  current: AudienceCols & { audienceFolder?: string | null } = OPEN,
) {
  const rule = await ruleFor(tx, orgId, folder);
  if (!rule) return { ...colsOf(current), audienceFolder: null };
  const kept = clampTo(current, rule, await heldOf(tx, orgId, rule));
  return { ...kept, audienceFolder: !independent(current) && sameAudience(kept, rule) ? rule.folder : null };
}

/** What a new page in a limited folder takes. */
const inherited = (rule: FolderRule | null) => (rule ? { ...colsOf(rule), audienceFolder: rule.folder } : {});

/** After a create or a move: the writer and the person asking keep the page, so nobody writes what they lose. */
async function requireStaysVisible(tx: Executor, actor: WikiActor, page: PageRow) {
  const who = actor.type === "person" ? actor.userId : actor.requestedByUserId;
  if (who && !(await sees(tx, who, page))) throw noAccess();
  if (actor.type === "agent" && !agentSees(actor.agentId, page)) throw noAccess();
  await requireEditor(tx, actor, page);
}

const accessOf = (r: AudienceCols) => ({
  audience: r.restricted ? { roleIds: r.audienceRoleIds, userIds: r.audienceUserIds } : null,
  agentIds: r.agentsLimited ? r.audienceAgentIds : null,
  editors: r.editorsLimited ? { roleIds: r.editorRoleIds, userIds: r.editorUserIds } : null,
  agentEditorIds: r.agentEditorsLimited ? r.agentEditorIds : null,
});

const folderAudienceOf = (rule: FolderRule | null): WikiFolderAudience | null =>
  rule && { folder: rule.folder, ...accessOf(rule) };

async function findAnyPage(db: Executor, orgId: string, ref: string, options: { deleted?: boolean } = {}) {
  const key = ref.trim();
  if (UUID.test(key)) {
    const [row] = await db
      .select()
      .from(wikiPages)
      .where(and(eq(wikiPages.orgId, orgId), eq(wikiPages.id, key)));
    if (row && (options.deleted ? row.deletedAt : !row.deletedAt)) return row;
    throw new NotFoundError("Page not found", "wiki.page_not_found");
  }
  const slug = wikiSlug(key) || key;
  if (!slug) throw new NotFoundError("Page not found", "wiki.page_not_found");
  if (options.deleted) {
    const [row] = await db
      .select()
      .from(wikiPages)
      .where(and(eq(wikiPages.orgId, orgId), eq(wikiPages.slug, slug), sql`${wikiPages.deletedAt} is not null`))
      .orderBy(desc(wikiPages.deletedAt))
      .limit(1);
    if (!row) throw new NotFoundError("Page not found", "wiki.page_not_found");
    return row;
  }
  // A current slug wins over another page's old alias, fetched in a single round-trip.
  const [row] = await db
    .select()
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.orgId, orgId),
        isNull(wikiPages.deletedAt),
        or(eq(wikiPages.slug, slug), sql`${wikiPages.aliases} && ${textArray([slug])}`),
      ),
    )
    .orderBy(sql`case when ${wikiPages.slug} = ${slug} then 0 else 1 end`)
    .limit(1);
  if (!row) throw new NotFoundError("Page not found", "wiki.page_not_found");
  return row;
}

// ── Views ────────────────────────────────────────────────────────────────────

async function summaries(db: Executor, rows: PageRow[]): Promise<WikiPageSummary[]> {
  if (rows.length === 0) return [];
  const byAgents = rows.filter((r) => r.updatedByType === "agent").map((r) => r.id);
  const latest = byAgents.length
    ? await db
        .select({ pageId: wikiPageVersions.pageId, requestedBy: wikiPageVersions.requestedByUserId })
        .from(wikiPageVersions)
        .where(
          and(
            inArray(wikiPageVersions.pageId, byAgents),
            sql`${wikiPageVersions.version} = (select p.version from wiki_pages p where p.id = ${wikiPageVersions.pageId})`,
          ),
        )
    : [];
  const behalf = new Map(latest.map((l) => [l.pageId, l.requestedBy]));
  return rows.map((r) => summary(r, behalf.get(r.id)));
}

function wikiAuthor(type: string, id: string, requestedBy?: string | null): WikiAuthor {
  return { type: type as WikiAuthor["type"], id, onBehalfOf: type === "agent" ? (requestedBy ?? null) : null };
}

function summary(r: PageRow, requestedBy?: string | null): WikiPageSummary {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    folder: r.folder,
    tags: r.tags,
    version: r.version,
    locked: r.locked,
    pinned: r.pinned,
    ...accessOf(r),
    audienceFolder: r.audienceFolder,
    excerpt: plainExcerpt(r.body, r.title),
    sourceType: r.source?.type ?? null,
    sourceName: r.source?.type === "message" ? null : (r.source?.id ?? null),
    importId: r.source?.importId ?? null,
    agentContext: r.agentContext,
    updatedAt: r.updatedAt.toISOString(),
    deletedAt: r.deletedAt?.toISOString() ?? null,
    updatedBy: wikiAuthor(r.updatedByType, r.updatedById, requestedBy),
  };
}

/** About 220 characters of plain text from the start of a page (a leading `# Title` is skipped). */
export function plainExcerpt(body: string, title = "", max = 220) {
  let text = body.replace(/^---\n[\s\S]*?\n---\n?/, "").replace(/```[\s\S]*?```/g, " ");
  if (text.includes("#"))
    text = text.replace(new RegExp(`^#\\s+${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m"), "");
  // With no closing delimiter the link patterns would retry every unmatched opening bracket.
  if (text.includes("]]"))
    text = text
      .replace(/!\[\[[^\]\n]*\]\]/g, " ")
      .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, "$2")
      .replace(/\[\[([^\]\n]+)\]\]/g, (_, t: string) => t.split("#")[0]?.split("/").pop() ?? t);
  if (text.includes("](") && text.includes(")")) text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  text = text
    .replace(/^\s*>\s*\[![\w-]+\][+-]?\s*/gm, "")
    .replace(/^\s*(#{1,6}|>|[-*+]\s+\[[ xX]\]|[-*+]|\d+[.)])\s*/gm, "")
    .replace(/[*_`~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${cutText(text, max).replace(/\s+\S*$/, "")}…` : text;
}

async function summaryOf(db: Executor, row: PageRow) {
  const [s] = await summaries(db, [row]);
  if (!s) throw new Error("wiki summary missing");
  return s;
}

async function backlinksOf(db: Database, actor: WikiActor, page: PageRow): Promise<WikiBacklink[]> {
  const rows = await db
    .select()
    .from(wikiLinks)
    .where(and(eq(wikiLinks.orgId, page.orgId), eq(wikiLinks.toPageId, page.id)))
    .orderBy(desc(wikiLinks.createdAt))
    .limit(200);
  const pageIds = rows.filter((r) => r.fromType === "page" && r.fromId !== page.id).map((r) => r.fromId);
  // Messages and issues only where the reader can see them (people: their channels and public ones).
  const viewer = actor.type === "person" ? actor.userId : null;
  const messageIds = rows.filter((r) => r.fromType === "message").map((r) => r.fromId);
  const issueIds = rows.filter((r) => r.fromType === "issue").map((r) => r.fromId);
  const [fromPages, foundMessages, foundIssues] = await Promise.all([
    pageIds.length
      ? db
          .select({ slug: wikiPages.slug, title: wikiPages.title, body: wikiPages.body })
          .from(wikiPages)
          .where(and(inArray(wikiPages.id, pageIds), isNull(wikiPages.deletedAt), visibleTo(actor)))
          .orderBy(asc(wikiPages.title))
      : [],
    messageIds.length && viewer
      ? db
          .select({
            id: messages.id,
            channelId: messages.channelId,
            body: messages.body,
            createdAt: messages.createdAt,
            channelName: channels.name,
            kind: channels.kind,
            dmKey: channels.dmKey,
            visibility: channels.visibility,
            memberId: channelMembers.id,
            admin: sql<boolean>`${adminChannelSql(sql`${channels.orgId}`, sql`${viewer}::text`)}`,
          })
          .from(messages)
          .innerJoin(channels, eq(channels.id, messages.channelId))
          .leftJoin(channelMembers, and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, viewer)))
          .where(
            and(
              eq(messages.orgId, page.orgId),
              inArray(messages.id, messageIds),
              isNull(messages.deletedAt),
              isNull(channels.archivedAt),
            ),
          )
          .orderBy(desc(messages.createdAt))
      : [],
    issueIds.length && viewer
      ? db
          .select({ number: issues.number, title: issues.title })
          .from(issues)
          .where(
            and(
              eq(issues.orgId, page.orgId),
              inArray(issues.id, issueIds),
              taskSeenSql("issues", sql`${viewer}::text`),
            ),
          )
          .orderBy(desc(issues.number))
      : [],
  ]);
  const out: WikiBacklink[] = [];
  for (const p of fromPages) out.push({ kind: "page", slug: p.slug, title: p.title, excerpt: excerpt(p.body, page) });
  if (viewer) {
    for (const m of foundMessages) {
      const admin = m.admin === true || String(m.admin) === "t";
      if (!(m.memberId || admin || (m.visibility === "public" && m.kind === "channel"))) continue;
      out.push({
        kind: "message",
        channelId: m.channelId,
        messageId: m.id,
        channelName: m.channelName,
        dm: m.kind === "dm" ? dmOther(m.dmKey, viewer) : null,
        excerpt: excerpt(m.body, page),
        at: m.createdAt.toISOString(),
      });
    }
    for (const i of foundIssues) {
      out.push({ kind: "issue", number: i.number, title: i.title });
    }
  }
  return out;
}

/** About 160 characters around the link. */
function excerpt(body: string, page: Pick<PageRow, "slug" | "aliases">) {
  const slugs = new Set([page.slug, ...page.aliases]);
  const ref = parseWikiLinks(body).find((r) => slugs.has(r.slug));
  const at = ref ? body.indexOf(`[[${ref.target}`) : -1;
  const start = Math.max(0, at - 60);
  const end = cutText(body, start + 160);
  const text = plainLine(cutTextEnd(end, end.length - start));
  return `${start > 0 ? "…" : ""}${text}${start + 160 < body.length ? "…" : ""}`;
}

async function detail(db: Database, actor: WikiActor, row: PageRow): Promise<WikiPageView> {
  const [versions, backlinks, links, reads, rule, canEdit] = await Promise.all([
    db
      .select({
        type: wikiPageVersions.authorType,
        id: wikiPageVersions.authorId,
        requestedBy: wikiPageVersions.requestedByUserId,
        version: wikiPageVersions.version,
      })
      .from(wikiPageVersions)
      .where(eq(wikiPageVersions.pageId, row.id))
      .orderBy(desc(wikiPageVersions.version))
      .limit(500),
    backlinksOf(db, actor, row),
    resolveOwnLinks(db, actor, row),
    pageReads(db, row),
    ruleFor(db, row.orgId, row.folder),
    actor.type === "agent" ? agentEdits(actor.agentId, row) : edits(db, actor.userId, row),
  ]);
  const authors: WikiAuthor[] = [];
  const seen = new Set<string>();
  for (const v of versions) {
    const key = `${v.type}:${v.id}:${v.requestedBy ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    authors.push(wikiAuthor(v.type, v.id, v.requestedBy));
  }
  const first = versions.at(-1);
  return {
    ...summary(row, versions.find((v) => v.version === row.version)?.requestedBy),
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    createdBy: wikiAuthor(row.createdByType, row.createdById, first?.version === 1 ? first.requestedBy : null),
    authors,
    backlinks,
    folderAudience: folderAudienceOf(rule),
    canEdit,
    links,
    source: row.source ?? null,
    reads,
  };
}

const READ_WINDOW_DAYS = 7;
const since = (days: number) => new Date(Date.now() - days * 86_400_000);

async function pageReads(db: Executor, row: PageRow): Promise<WikiPageReads> {
  const from = since(READ_WINDOW_DAYS);
  const [byAgent, [last]] = await Promise.all([
    db
      .select({ agentId: wikiPageReads.agentId, count: sql<number>`count(*)::int` })
      .from(wikiPageReads)
      .innerJoin(agents, eq(agents.id, wikiPageReads.agentId))
      .where(and(eq(wikiPageReads.pageId, row.id), gte(wikiPageReads.createdAt, from), isNull(agents.archivedAt)))
      .groupBy(wikiPageReads.agentId)
      .orderBy(desc(sql`count(*)`)),
    db
      .select({
        agentId: wikiPageReads.agentId,
        channelId: wikiPageReads.channelId,
        at: wikiPageReads.createdAt,
        channelName: channels.name,
        kind: channels.kind,
        visibility: channels.visibility,
      })
      .from(wikiPageReads)
      .leftJoin(channels, eq(channels.id, wikiPageReads.channelId))
      .where(and(eq(wikiPageReads.pageId, row.id), gte(wikiPageReads.createdAt, from)))
      .orderBy(desc(wikiPageReads.createdAt))
      .limit(1),
  ]);
  const open = last?.kind === "channel" && last.visibility === "public";
  return {
    total: byAgent.reduce((n, r) => n + r.count, 0),
    agents: byAgent.map((r) => ({ agentId: r.agentId, count: r.count })),
    last: last
      ? {
          agentId: last.agentId,
          channelId: open ? last.channelId : null,
          channelName: open ? (last.channelName ?? null) : null,
          at: last.at.toISOString(),
        }
      : null,
  };
}

/**
 * Agents used these pages: in the run's context (`context`) or opened with `read_wiki_page` (`opened`, the default).
 * Best effort: never fails the run. Now and then drops reads older than 30 days.
 */
export async function recordWikiReads(
  db: Executor,
  input: {
    orgId: string;
    agentId: string;
    runId?: string | null;
    channelId?: string | null;
    pageIds: string[];
    kind?: "context" | "opened";
  },
) {
  const ids = [...new Set(input.pageIds)];
  if (ids.length === 0) return;
  try {
    await db.insert(wikiPageReads).values(
      ids.map((pageId) => ({
        orgId: input.orgId,
        pageId,
        agentId: input.agentId,
        runId: input.runId ?? null,
        channelId: input.channelId ?? null,
        kind: input.kind ?? "opened",
      })),
    );
    if (Math.random() < 0.02) {
      await db
        .delete(wikiPageReads)
        .where(and(eq(wikiPageReads.orgId, input.orgId), lt(wikiPageReads.createdAt, since(30))));
    }
  } catch {
    // Counting reads must never break an answer.
  }
}

/**
 * "What the agents read most": pages by how often agents opened them in the last 7 days, with the agents that did.
 * A page that only went into a run's context isn't counted: that is the search's choice, not the agent's.
 */
export async function topWikiReads(db: Database, actor: WikiActor, orgId: string, limit = 8) {
  await requireReader(db, actor, orgId);
  const rows = await db
    .select({
      pageId: wikiPageReads.pageId,
      agentId: wikiPageReads.agentId,
      count: sql<number>`count(*)::int`,
      slug: wikiPages.slug,
      title: wikiPages.title,
    })
    .from(wikiPageReads)
    .innerJoin(wikiPages, eq(wikiPages.id, wikiPageReads.pageId))
    .innerJoin(agents, eq(agents.id, wikiPageReads.agentId))
    .where(
      and(
        eq(wikiPageReads.orgId, orgId),
        eq(wikiPageReads.kind, "opened"),
        gte(wikiPageReads.createdAt, since(READ_WINDOW_DAYS)),
        isNull(wikiPages.deletedAt),
        isNull(agents.archivedAt),
        visibleTo(actor),
      ),
    )
    .groupBy(wikiPageReads.pageId, wikiPageReads.agentId, wikiPages.slug, wikiPages.title);
  const pages = new Map<
    string,
    { slug: string; title: string; total: number; agents: { agentId: string; count: number }[] }
  >();
  for (const r of rows) {
    const p = pages.get(r.pageId) ?? { slug: r.slug, title: r.title, total: 0, agents: [] };
    p.total += r.count;
    p.agents.push({ agentId: r.agentId, count: r.count });
    pages.set(r.pageId, p);
  }
  return [...pages.values()]
    .map((p) => ({ ...p, agents: p.agents.sort((a, b) => b.count - a.count) }))
    .sort((a, b) => b.total - a.total || a.title.localeCompare(b.title))
    .slice(0, limit);
}

/** The page's own links; a limited page the reader doesn't see shows as not written. */
async function resolveOwnLinks(db: Executor, actor: WikiActor, row: PageRow) {
  const refs = parseWikiLinks(row.body);
  const pages = await pagesBySlug(
    db,
    row.orgId,
    refs.map((r) => r.slug),
  );
  const hidden = [...pages.values()].filter((p) => p.restricted).map((p) => p.id);
  if (actor.type === "person" && hidden.length) {
    const seen = await visibleWikiPageIds(db, actor.userId, hidden);
    for (const [slug, p] of pages) if (p.restricted && !seen.has(p.id)) pages.delete(slug);
  }
  if (actor.type === "agent" && pages.size) {
    const seen = await visibleIds(
      db,
      actor,
      [...pages.values()].map((p) => p.id),
    );
    for (const [slug, p] of pages) if (!seen.has(p.id)) pages.delete(slug);
  }
  return refs.map((r) => {
    const p = pages.get(r.slug);
    return { target: r.target, slug: p?.slug ?? r.slug, title: p?.title ?? null, exists: Boolean(p) };
  });
}

// ── Writes ───────────────────────────────────────────────────────────────────

async function addVersion(tx: Executor, rows: PageRow | PageRow[], actor: WikiActor, note: string) {
  const author = authorCols(actor);
  const pages = Array.isArray(rows) ? rows : [rows];
  // The caller has just inserted or updated these rows in this transaction.
  await tx.execute(sql`insert into wiki_page_versions
    (org_id,page_id,version,title,body,folder,tags,author_type,author_id,requested_by_user_id,note)
    select org_id,id,version,title,body,folder,tags,${author.type},${author.id},${author.requestedBy},${cutText(note, 500)}
    from ${wikiPages} where ${inArray(
      wikiPages.id,
      pages.map((p) => p.id),
    )}`);
}

/** Of the new pages naming an unresolved target, the first one gets it. Existing links stay put. */
async function claimLinks(tx: Executor, input: PageRow | PageRow[]) {
  const rows = Array.isArray(input) ? input : [input];
  const claims = new Map<string, string>();
  for (const p of rows) for (const key of [p.slug, ...p.aliases]) if (!claims.has(key)) claims.set(key, p.id);
  await tx.execute(sql`update ${wikiLinks} l set to_page_id=c.value::uuid
   from jsonb_each_text(${JSON.stringify(Object.fromEntries(claims))}::jsonb) c
   where l.org_id=${rows[0]?.orgId} and l.to_page_id is null and l.to_slug=c.key`);
}

async function announce(
  deps: WikiDeps,
  orgId: string,
  page: WikiPageSummary,
  action:
    | "created"
    | "updated"
    | "renamed"
    | "moved"
    | "deleted"
    | "restored"
    | "locked"
    | "unlocked"
    | "pinned"
    | "unpinned"
    | "audience"
    | "context"
    | "imported",
  extra: Record<string, unknown> = {},
) {
  caches.contextPresence.delete(`${orgId}:wiki`);
  // The broadcast reaches every member: a restricted page goes out as its id alone (the apps refetch what they see).
  const shown = page.audience ? { id: page.id, restricted: true } : page;
  await publishOrgEvent(deps.pubsub, {
    type: "org.broadcast",
    orgId,
    event: { type: "wiki.page.updated", action, page: shown, ...(page.audience ? {} : extra) },
  });
}

/** A live address wins over an alias. Numbered addresses share their first 76
 * characters. Load their families together, only if a name actually collides. */
function slugPicker(tx: Executor, orgId: string, bases: string[], taken: Set<string>) {
  let loaded = false;
  const next = new Map<string, number>();
  return async (wanted: string) => {
    const base = wanted || "pagina";
    if (taken.has(base) && !loaded) {
      const prefixes = textArray([...new Set(bases.map((b) => b.slice(0, 76)))]);
      const rows = rowsOf<{ slug: string }>(
        await tx.execute(sql`select slug from ${wikiPages}
        where org_id=${orgId} and deleted_at is null
        and regexp_replace(slug, '-[0-9]{1,3}$', '') = any(${prefixes})`),
      );
      for (const r of rows) taken.add(r.slug);
      loaded = true;
    }
    if (!taken.has(base)) {
      taken.add(base);
      return base;
    }
    const prefix = base.slice(0, 76);
    for (let n = next.get(prefix) ?? 2; n < 200; n++) {
      const slug = `${prefix}-${n}`;
      if (!taken.has(slug)) {
        next.set(prefix, n + 1);
        taken.add(slug);
        return slug;
      }
    }
    throw new ConflictError("No free address for this page", "wiki.no_free_slug");
  };
}

const freeSlug = (tx: Executor, orgId: string, wanted: string) =>
  slugPicker(tx, orgId, [wanted], new Set([wanted]))(wanted);

export interface WikiPageInput {
  title: string;
  body?: string;
  folder?: string;
  tags?: string[];
  /** Change note for the first version. */
  note?: string;
  source?: { type: string; id: string; channelId?: string } | null;
  /** Who sees it (ADR 0151), inside its folder's audience; left out, its folder's or everyone. */
  audience?: Audience;
}

/** The columns for an audience chosen at creation: whoever writes or asks stays in it. */
async function chosenCols(tx: Executor, actor: WikiActor, orgId: string, audience: Audience | undefined) {
  if (audience?.mode !== "people") return OPEN;
  const who = actor.type === "person" ? actor.userId : actor.requestedByUserId;
  const { userIds } = await cleanPeople(tx, orgId, {
    roleIds: [],
    userIds: [...audience.userIds, ...(who ? [who] : [])],
  });
  return { ...OPEN, restricted: true, audienceUserIds: userIds };
}

/** Creates a page. A title already in use gets `-2` etc. in its slug only when `allowDuplicate`. */
export async function createWikiPage(
  deps: WikiDeps,
  actor: WikiActor,
  orgId: string,
  input: WikiPageInput,
  options: { allowDuplicate?: boolean } = {},
): Promise<WikiPageView> {
  const { db } = deps;
  await requireWriter(db, actor, orgId);
  const title = cleanTitle(input.title);
  const body = cleanBody(input.body);
  const folder = cleanFolder(
    input.folder ?? (input.title.includes("/") ? input.title.split("/").slice(0, -1).join("/") : ""),
  );
  // "Pasta/Título" names its folder only when no folder comes apart; with one, the whole title stays.
  const leafTitle =
    input.folder === undefined ? cleanTitle(title.split("/").pop() ?? title) : cleanTitle(keepSlashes(title));
  const author = authorCols(actor);
  const row = await db.transaction(async (tx) => {
    const wanted = wikiSlug(leafTitle);
    if (!wanted) throw new ValidationError("The title needs letters or numbers", "wiki.title_empty_slug");
    const existing = (await pagesBySlug(tx, orgId, [wanted])).get(wanted);
    // A restricted page the writer doesn't see takes the next free slug instead of naming itself in the conflict.
    const who = actor.type === "person" ? actor.userId : actor.requestedByUserId;
    const hidden =
      existing &&
      ((existing.restricted && who && !(await sees(tx, who, existing))) ||
        (actor.type === "agent" && !(await visibleIds(tx, actor, [existing.id])).has(existing.id)));
    if (existing && existing.slug === wanted && !options.allowDuplicate && !hidden) {
      throw new ConflictError(`A page "${existing.title}" already exists`, "slug_taken", {
        title: existing.title,
        slug: existing.slug,
      });
    }
    const slug = existing && existing.slug === wanted ? await freeSlug(tx, orgId, wanted) : wanted;
    const [page] = await tx
      .insert(wikiPages)
      .values({
        orgId,
        slug,
        title: leafTitle,
        body,
        folder,
        tags: cleanTags(input.tags) ?? [],
        ...(await placement(tx, orgId, folder, await chosenCols(tx, actor, orgId, input.audience))),
        source: input.source ?? null,
        createdByType: author.type,
        createdById: author.id,
        updatedByType: author.type,
        updatedById: author.id,
      })
      .returning();
    if (!page) throw new Error("wiki insert returned nothing");
    await requireStaysVisible(tx, actor, page);
    await addVersion(tx, page, actor, input.note ?? (await defaultNote(tx, actor, "created the page")));
    await syncWikiLinks(tx, orgId, { type: "page", id: page.id }, body);
    await claimLinks(tx, page);
    await enqueueIndex(tx, { orgId, kind: "wiki", sourceId: page.id });
    await recordAudit(tx, {
      orgId,
      actor: auditActor(actor),
      action: "wiki.page_created",
      target: { type: "wiki_page", id: page.id },
      details: { slug, title: leafTitle, ...(actor.type === "agent" ? { requestedBy: actor.requestedByUserId } : {}) },
    });
    return page;
  });
  const view = await detail(db, actor, row);
  await announce(deps, orgId, view, "created");
  return view;
}

export type WikiImportNote = AppApi.WikiImportNote;

/** Where an import's notes came from: an Obsidian vault, a GitHub link, or Markdown files. */
export const WIKI_IMPORT_SOURCES = [
  "obsidian",
  "github",
  "files",
] as const satisfies readonly AppApi.WikiImportSource[];

export type WikiImportInput = AppApi.WikiImportInput;

export const WIKI_IMPORT_MAX_NOTES = 500;

/** Obsidian allows `#`, `[`, `]` and `|` in some file names; our titles don't. */
const importTitle = (name: string) =>
  cutText(
    name
      .replace(/[[\]|#^]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    WIKI_LIMITS.title,
  );

/** An import without a name of its own. */
const SOURCE_NAME: Record<WikiImportInput["source"]["type"], string> = {
  obsidian: "Obsidian",
  github: "GitHub",
  files: "Markdown",
};

/**
 * Imports notes (an Obsidian vault, read by the app) as pages: one version
 * each ("imported from …"), folders, tags and aliases kept, `[[links]]`
 * resolved among the new pages and the existing ones. Notes that can't be
 * pages (no usable title, too long) come back in `failed` and the rest still
 * go in; tags, aliases and attachment names past their limits are cut. With
 * `importId`, a note that import already brought (same folder and title) isn't
 * made again: it comes back in `created`, so sending a batch twice is safe.
 */
export async function importWikiPages(
  deps: WikiDeps,
  userId: string,
  orgId: string,
  input: WikiImportInput,
): Promise<{
  created: WikiPageSummary[];
  skipped: string[];
  failed: { title: string; reason: "title" | "too_long" }[];
}> {
  const { db } = deps;
  const actor: WikiActor = { type: "person", userId };
  await requireWriter(db, actor, orgId);
  if (input.notes.length > WIKI_IMPORT_MAX_NOTES) {
    throw new ValidationError(`At most ${WIKI_IMPORT_MAX_NOTES} notes per request`, "wiki.import_too_many", {
      max: WIKI_IMPORT_MAX_NOTES,
    });
  }
  const sourceName = cutText(input.source.name.replace(/\s+/g, " ").trim(), 80) || SOURCE_NAME[input.source.type];
  const base = cleanFolder(input.folder);
  const skipped: string[] = [];
  const failed: { title: string; reason: "title" | "too_long" }[] = [];
  const note = `imported from "${sourceName}"`;
  const rows = await db.transaction(async (tx) => {
    // Concurrent retries must observe the first commit before choosing addresses.
    if (input.importId)
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`wiki-import:${orgId.toLowerCase()}:${userId}:${input.importId}`},0))`,
      );
    const notes = input.notes.map((n) => {
      const raw = importTitle(n.title);
      return { n, raw, wanted: wikiSlug(raw), alternative: importTitle(`${raw} (${sourceName})`) };
    });
    // A batch sent again (its answer was lost, or "Tentar de novo") finds its notes already in: they count as in, once.
    const mine =
      input.importId && notes.length
        ? await tx
            .select()
            .from(wikiPages)
            .where(
              and(
                eq(wikiPages.orgId, orgId),
                isNull(wikiPages.deletedAt),
                eq(wikiPages.createdById, userId),
                inArray(
                  wikiPages.title,
                  notes.flatMap((o) => [o.raw, o.alternative]),
                ),
                sql`${wikiPages.source}->>'importId' = ${input.importId}`,
              ),
            )
        : [];
    const already = groupBy(mine, (p) => `${p.folder}\n${p.title}`);
    const again = new Set<PageRow>();
    const pending = notes.flatMap(({ n, raw, wanted, alternative }) => {
      if (!raw || !wanted) {
        failed.push({ title: n.title, reason: "title" });
        return [];
      }
      if (n.body.length > WIKI_LIMITS.body) {
        failed.push({ title: raw, reason: "too_long" });
        return [];
      }
      let folder: string;
      try {
        folder = cleanFolder([base, n.folder ?? ""].filter(Boolean).join("/"));
      } catch {
        folder = base;
      }
      const sent = already.get(`${folder}\n${raw}`) ?? already.get(`${folder}\n${alternative}`);
      if (sent) {
        // File names can normalize to the same title. Match their contents before falling back to the title.
        const same = sent.filter((p) => p.body === n.body);
        const candidates = same.length ? same : sent;
        const match = candidates.find((p) => !again.has(p)) ?? candidates[0];
        if (match) again.add(match);
        return [];
      }
      return [{ n, raw, wanted, alternative, folder, links: linkSlugs(n.body) }];
    });
    const made: PageRow[] = [];
    if (pending.length) {
      const closest = folderRules(
        await tx.select().from(wikiFolderAudiences).where(eq(wikiFolderAudiences.orgId, orgId)),
      );
      const names = pending.flatMap((o) => [o.wanted, wikiSlug(o.alternative)]);
      const known = await pagesBySlug(tx, orgId, names.concat(pending.flatMap((o) => o.links)));
      const reserve = slugPicker(tx, orgId, names, new Set([...known.values()].map((p) => p.slug)));
      const staged = new Map<string, string[]>();
      const batch: (typeof wikiPages.$inferInsert)[] = [];
      let size = 0;
      const flush = async () => {
        if (!batch.length) return;
        const rows = await tx.insert(wikiPages).values(batch).returning();
        const bySlug = new Map(rows.map((p) => [p.slug, p]));
        for (const entry of batch) {
          const page = bySlug.get(entry.slug);
          if (!page) throw new Error("wiki insert returned nothing");
          if (page.restricted || page.editorsLimited) await requireStaysVisible(tx, actor, page);
          made.push(page);
        }
        batch.length = 0;
        size = 0;
      };
      for (const { n, raw, wanted, alternative, folder, links } of pending) {
        const before = known.has(wanted) && !staged.has(wanted);
        if (before && input.onConflict === "skip") {
          skipped.push(raw);
          continue;
        }
        const title = before ? alternative : raw;
        const slug = await reserve(wikiSlug(title));
        staged.set(slug, links);
        const aliases = [...new Set((n.aliases ?? []).map(wikiSlug).filter((a) => a && a !== slug))].slice(0, 20);
        const attachments = Object.fromEntries(
          Object.entries(n.attachments ?? {})
            .filter(([name]) => name.length <= 300)
            .slice(0, 200),
        );
        batch.push({
          orgId,
          slug,
          aliases,
          title,
          body: n.body,
          folder,
          tags: cleanTags(n.tags) ?? [],
          ...inherited(closest(folder)),
          source: {
            type: input.source.type,
            id: sourceName,
            ...(input.importId ? { importId: input.importId } : {}),
            ...(Object.keys(attachments).length ? { attachments } : {}),
          },
          createdByType: "person",
          createdById: userId,
          updatedByType: "person",
          updatedById: userId,
        });
        size += n.body.length;
        if (size >= 2_000_000) await flush();
      }
      await flush();
      if (made.length) {
        await addVersion(tx, made, actor, note);
        // Link each note against the pages known at its position, including itself.
        // A later canonical slug cannot redirect an earlier link to an alias.
        const links: (typeof wikiLinks.$inferInsert)[] = [];
        for (const p of made) {
          known.set(p.slug, p);
          for (const a of p.aliases) if (!known.has(a)) known.set(a, p);
          links.push(...wikiLinkRows(orgId, { type: "page", id: p.id }, staged.get(p.slug) ?? [], known));
        }
        await insertWikiLinks(tx, links);
        await claimLinks(tx, made);
        await enqueueIndexes(
          tx,
          orgId,
          "wiki",
          made.map((p) => p.id),
        );
      }
    }
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "wiki.imported",
      target: { type: "wiki", id: orgId },
      details: {
        source: input.source.type,
        name: sourceName,
        importId: input.importId ?? null,
        created: made.length,
        alreadyIn: again.size,
        skipped: skipped.length,
        failed: failed.length,
      },
    });
    return [...made, ...again];
  });
  const created = await summaries(db, rows);
  const first = created[0];
  if (first) await announce(deps, orgId, first, "imported", { count: created.length });
  return { created, skipped, failed };
}

/** "by Theo, at Walter's request: …" for agent edits; the given text for people. */
async function defaultNote(db: Executor, actor: WikiActor, what: string) {
  if (actor.type === "person") return what;
  const [[agent], [person]] = await Promise.all([
    db.select({ name: agents.name }).from(agents).where(eq(agents.id, actor.agentId)),
    actor.requestedByUserId
      ? db.select({ name: users.name }).from(users).where(eq(users.id, actor.requestedByUserId))
      : Promise.resolve([]),
  ]);
  return `by ${agent?.name ?? "agent"}${person ? `, at ${person.name}'s request` : ""}: ${what}`;
}

/** The notes `defaultNote` and the server write, by code (the author is shown apart, so only the action). */
const NOTE_PATTERNS: [RegExp, string, string[]][] = [
  [/^created the page$/, "created", []],
  [/^edited$/, "edited", []],
  [/^rewrote the section "(.*)"$/, "rewrote_section", ["section"]],
  [/^added a passage$/, "appended", []],
  [/^renamed from "(.*)" to "(.*)"$/, "renamed", ["from", "to"]],
  [/^link updated: "(.*)" → "(.*)"$/, "link_updated", ["from", "to"]],
  [/^moved to the root$/, "moved_root", []],
  [/^moved to "(.*)"$/, "moved", ["folder"]],
  [/^saved a message$/, "saved_message", []],
  [/^created from a message$/, "created_from_message", []],
  [/^imported from "(.*)"$/, "imported", ["source"]],
];

/** `noteCode`/`noteParams` of a version note the server wrote; nothing for a person's own note. */
export function wikiNoteDetail(note: string): { noteCode: string; noteParams: Record<string, string> } | null {
  const action = note.replace(/^by [^:]+: /, "");
  for (const [pattern, code, names] of NOTE_PATTERNS) {
    const m = pattern.exec(action);
    if (m) return { noteCode: code, noteParams: Object.fromEntries(names.map((n, i) => [n, m[i + 1] ?? ""])) };
  }
  return null;
}

export interface WikiPagePatch extends Omit<AppApi.WikiUpdateInput, "body"> {
  body?: string;
}

/** Saves an edit as a new version, if nobody saved since `baseVersion`. A new title doesn't change the slug (see rename). */
export async function updateWikiPage(
  deps: WikiDeps,
  actor: WikiActor,
  orgId: string,
  ref: string,
  patch: WikiPagePatch,
): Promise<WikiPageView> {
  const { db } = deps;
  const current = await findPage(db, actor, orgId, ref);
  await requireWriter(db, actor, orgId, current);
  if (current.version !== patch.baseVersion) throw new WikiVersionConflictError(current.version);
  const next = {
    title: patch.title !== undefined ? cleanTitle(patch.title) : current.title,
    body: patch.body !== undefined ? cleanBody(patch.body) : current.body,
    folder: patch.folder !== undefined ? cleanFolder(patch.folder) : current.folder,
    tags: cleanTags(patch.tags) ?? current.tags,
  };
  const unchanged =
    next.title === current.title &&
    next.body === current.body &&
    next.folder === current.folder &&
    next.tags.join("\n") === current.tags.join("\n");
  if (unchanged) return detail(db, actor, current);
  const author = authorCols(actor);
  const row = await db.transaction(async (tx) => {
    const [page] = await tx
      .update(wikiPages)
      .set({
        ...next,
        // A move keeps the page's audience inside the folder it lands in; out of one it stays limited.
        ...(next.folder !== current.folder ? await placement(tx, orgId, next.folder, current) : {}),
        version: sql`${wikiPages.version} + 1`,
        updatedByType: author.type,
        updatedById: author.id,
        updatedAt: new Date(),
      })
      .where(and(eq(wikiPages.id, current.id), eq(wikiPages.version, patch.baseVersion), isNull(wikiPages.deletedAt)))
      .returning();
    if (!page) {
      const [now] = await tx.select({ version: wikiPages.version }).from(wikiPages).where(eq(wikiPages.id, current.id));
      throw new WikiVersionConflictError(now?.version ?? current.version);
    }
    if (next.folder !== current.folder) await requireStaysVisible(tx, actor, page);
    await addVersion(tx, page, actor, patch.note?.trim() || (await defaultNote(tx, actor, "edited")));
    if (next.body !== current.body) await syncWikiLinks(tx, orgId, { type: "page", id: page.id }, next.body);
    await enqueueIndex(tx, { orgId, kind: "wiki", sourceId: page.id });
    await recordAudit(tx, {
      orgId,
      actor: auditActor(actor),
      action: "wiki.page_updated",
      target: { type: "wiki_page", id: page.id },
      details: { version: page.version, ...(actor.type === "agent" ? { requestedBy: actor.requestedByUserId } : {}) },
    });
    return page;
  });
  const view = await detail(db, actor, row);
  await announce(deps, orgId, view, "updated");
  return view;
}

/** The body with `text` added: at the end, or at the end of the section `section` (created if missing). */
export function appendToSection(body: string, text: string, section?: string | null) {
  const add = text.trim();
  if (!section) return body.trim() ? `${body.replace(/\s+$/, "")}\n\n${add}\n` : `${add}\n`;
  const range = findSection(body, section);
  if (!range) return `${body.replace(/\s+$/, "")}${body.trim() ? "\n\n" : ""}## ${section.trim()}\n\n${add}\n`;
  const before = body.slice(0, range.end).replace(/\s+$/, "");
  const after = body.slice(range.end);
  return `${before}\n\n${add}\n${after ? `\n${after.replace(/^\s+/, "")}` : ""}`;
}

/** The body with the section's content replaced (heading kept; added at the end if missing). */
export function replaceSection(body: string, section: string, text: string) {
  const range = findSection(body, section);
  if (!range) return appendToSection(body, text, section);
  const after = body.slice(range.end);
  return `${body.slice(0, range.contentStart)}\n${text.trim()}\n${after ? `\n${after.replace(/^\s+/, "")}` : ""}`;
}

/** Where a `#`-heading section is: from its line to the next heading of the same or a higher level. */
function findSection(body: string, section: string) {
  const want = section.trim().toLowerCase();
  const lines = body.split("\n");
  let offset = 0;
  let start = -1;
  let level = 0;
  let contentStart = 0;
  for (const line of lines) {
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      const hl = (h[1] as string).length;
      if (start >= 0 && hl <= level) return { start, contentStart, end: offset };
      if (start < 0 && (h[2] as string).trim().toLowerCase() === want) {
        start = offset;
        level = hl;
        contentStart = offset + line.length;
      }
    }
    offset += line.length + 1;
  }
  return start >= 0 ? { start, contentStart, end: body.length } : null;
}

/** Appends a block to a page (as a new version): agents, and "Save to wiki". */
export async function appendToWikiPage(
  deps: WikiDeps,
  actor: WikiActor,
  orgId: string,
  ref: string,
  input: { text: string; section?: string | null; mode?: "append" | "replace_section"; note?: string },
) {
  const page = await findPage(deps.db, actor, orgId, ref);
  const body =
    input.mode === "replace_section" && input.section
      ? replaceSection(page.body, input.section, input.text)
      : appendToSection(page.body, input.text, input.section);
  return updateWikiPage(deps, actor, orgId, page.id, {
    baseVersion: page.version,
    body,
    note:
      input.note ??
      (await defaultNote(
        deps.db,
        actor,
        input.mode === "replace_section" ? `rewrote the section "${input.section}"` : "added a passage",
      )),
  });
}

/**
 * New title (and slug). Old links keep working (the old slug becomes an
 * alias) and the `[[…]]` in other pages are rewritten to the new title.
 */
export async function renameWikiPage(
  deps: WikiDeps,
  actor: WikiActor,
  orgId: string,
  ref: string,
  input: { title: string },
): Promise<WikiPageView> {
  const { db } = deps;
  const current = await findPage(db, actor, orgId, ref);
  await requireWriter(db, actor, orgId, current);
  // Renaming never moves (moving has its own call): the whole title stays.
  const title = cleanTitle(keepSlashes(input.title));
  const wanted = wikiSlug(title);
  if (!wanted) throw new ValidationError("The title needs letters or numbers", "wiki.title_empty_slug");
  const author = authorCols(actor);
  const oldSlugs = new Set([current.slug, ...current.aliases]);
  const { row, touched } = await db.transaction(async (tx) => {
    let slug = current.slug;
    if (wanted !== current.slug) {
      const [taken] = await tx
        .select({ id: wikiPages.id, title: wikiPages.title, restricted: wikiPages.restricted })
        .from(wikiPages)
        .where(and(eq(wikiPages.orgId, orgId), eq(wikiPages.slug, wanted), isNull(wikiPages.deletedAt)));
      const who = actor.type === "person" ? actor.userId : actor.requestedByUserId;
      // A page the renamer doesn't see is never named: the page takes the next free address instead.
      if (taken?.restricted && who && !(await sees(tx, who, taken))) slug = await freeSlug(tx, orgId, wanted);
      else if (taken)
        throw new ConflictError(`A page "${taken.title}" already uses this address`, "slug_taken", {
          title: taken.title,
        });
      else slug = wanted;
    }
    const aliases = [...new Set([...current.aliases, current.slug])].filter((a) => a !== slug).slice(-20);
    const [page] = await tx
      .update(wikiPages)
      .set({
        title,
        slug,
        aliases,
        version: sql`${wikiPages.version} + 1`,
        updatedByType: author.type,
        updatedById: author.id,
        updatedAt: new Date(),
      })
      .where(eq(wikiPages.id, current.id))
      .returning();
    if (!page) throw new NotFoundError("Page not found", "wiki.page_not_found");
    await addVersion(tx, page, actor, await defaultNote(tx, actor, `renamed from "${current.title}" to "${title}"`));
    await claimLinks(tx, page);
    // Pages that link here: rewrite their `[[…]]` to the new title, as a new version each. Not for a restricted
    // page: its new title would land in pages its audience doesn't cover, and the old slug resolves as an alias.
    const linking =
      current.restricted || current.agentsLimited
        ? []
        : await tx
            .select({ id: wikiLinks.fromId })
            .from(wikiLinks)
            .where(and(eq(wikiLinks.orgId, orgId), eq(wikiLinks.fromType, "page"), eq(wikiLinks.toPageId, page.id)));
    const touched: string[] = [];
    for (const { id } of linking) {
      const [other] = await tx
        .select()
        .from(wikiPages)
        .where(and(eq(wikiPages.id, id), isNull(wikiPages.deletedAt)));
      if (!other) continue;
      const body = rewriteLinks(other.body, oldSlugs, title);
      if (body === other.body) continue;
      const [saved] = await tx
        .update(wikiPages)
        .set({ body, version: sql`${wikiPages.version} + 1`, updatedAt: new Date() })
        .where(eq(wikiPages.id, other.id))
        .returning();
      if (!saved) continue;
      await addVersion(tx, saved, actor, `link updated: "${current.title}" → "${title}"`);
      await syncWikiLinks(tx, orgId, { type: "page", id: saved.id }, saved.body);
      await enqueueIndex(tx, { orgId, kind: "wiki", sourceId: saved.id });
      touched.push(saved.id);
    }
    // The page's own row, re-read in case it linked to itself.
    const [fresh] = await tx.select().from(wikiPages).where(eq(wikiPages.id, page.id));
    await enqueueIndex(tx, { orgId, kind: "wiki", sourceId: page.id });
    await recordAudit(tx, {
      orgId,
      actor: auditActor(actor),
      action: "wiki.page_renamed",
      target: { type: "wiki_page", id: page.id },
      details: {
        from: { title: current.title, slug: current.slug },
        to: { title, slug },
        linksUpdated: touched.length,
      },
    });
    return { row: fresh ?? page, touched };
  });
  const view = await detail(db, actor, row);
  await announce(deps, orgId, view, "renamed", { previousSlug: current.slug, updatedPageIds: touched });
  return view;
}

/** `[[Old#section|text]]` → `[[New#section|text]]` for links to any of `slugs` (code is left alone). */
export function rewriteLinks(body: string, slugs: Set<string>, newTitle: string) {
  const parts = body.split(/(```[\s\S]*?```|`[^`\n]*`)/);
  return parts
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/\[\[([^[\]\n]+)\]\]/g, (whole, inner: string) => {
            const bar = inner.indexOf("|");
            const target = bar >= 0 ? inner.slice(0, bar) : inner;
            const hash = target.indexOf("#");
            const title = (hash >= 0 ? target.slice(0, hash) : target).trim();
            if (!slugs.has(wikiSlug(title))) return whole;
            const folder = title.includes("/") ? `${title.split("/").slice(0, -1).join("/")}/` : "";
            const section = hash >= 0 ? target.slice(hash) : "";
            const label = bar >= 0 ? inner.slice(bar) : "";
            return `[[${folder}${newTitle}${section}${label}]]`;
          }),
    )
    .join("");
}

/** Moves a page to another folder ("" = the root). */
export async function moveWikiPage(deps: WikiDeps, actor: WikiActor, orgId: string, ref: string, folder: string) {
  const page = await findPage(deps.db, actor, orgId, ref);
  const view = await updateWikiPage(deps, actor, orgId, page.id, {
    baseVersion: page.version,
    folder,
    note: await defaultNote(
      deps.db,
      actor,
      cleanFolder(folder) ? `moved to "${cleanFolder(folder)}"` : "moved to the root",
    ),
  });
  await recordAudit(deps.db, {
    orgId,
    actor: auditActor(actor),
    action: "wiki.page_moved",
    target: { type: "wiki_page", id: page.id },
    details: { from: page.folder, to: view.folder },
  });
  return view;
}

/**
 * Soft delete: links to it show as missing; restore brings it back. It leaves the agents' context for good, so a
 * restore never pushes the workspace past `WIKI_CONTEXT_MAX`.
 */
export async function deleteWikiPage(deps: WikiDeps, actor: WikiActor, orgId: string, ref: string) {
  const { db } = deps;
  const page = await findPage(db, actor, orgId, ref);
  await requireWriter(db, actor, orgId, page);
  const row = await db.transaction(async (tx) => {
    const [deleted] = await tx
      .update(wikiPages)
      .set({ deletedAt: new Date(), updatedAt: new Date(), agentContext: false })
      .where(eq(wikiPages.id, page.id))
      .returning();
    await tx.update(wikiLinks).set({ toPageId: null }).where(eq(wikiLinks.toPageId, page.id));
    await enqueueIndex(tx, { orgId, kind: "wiki", sourceId: page.id });
    await recordAudit(tx, {
      orgId,
      actor: auditActor(actor),
      action: "wiki.page_deleted",
      target: { type: "wiki_page", id: page.id },
      details: { slug: page.slug, title: page.title },
    });
    return deleted ?? page;
  });
  await announce(deps, orgId, await summaryOf(db, row), "deleted");
}

/** Brings a deleted page back (by id, or the most recently deleted page with that slug). */
export async function restoreWikiPage(deps: WikiDeps, actor: WikiActor, orgId: string, ref: string) {
  const { db } = deps;
  const page = await findPage(db, actor, orgId, ref, { deleted: true });
  await requireWriter(db, actor, orgId, page);
  const row = await db.transaction(async (tx) => {
    const [taken] = await tx
      .select({ id: wikiPages.id })
      .from(wikiPages)
      .where(and(eq(wikiPages.orgId, orgId), eq(wikiPages.slug, page.slug), isNull(wikiPages.deletedAt)));
    // No title: the page holding the address may be one the restorer doesn't see.
    if (taken) throw new ConflictError("Another page uses this address: rename it first", "wiki.restore_slug_taken");
    const [restored] = await tx
      .update(wikiPages)
      .set({ deletedAt: null, updatedAt: new Date() })
      .where(eq(wikiPages.id, page.id))
      .returning();
    if (!restored) throw new NotFoundError("Page not found", "wiki.page_not_found");
    await claimLinks(tx, restored);
    await enqueueIndex(tx, { orgId, kind: "wiki", sourceId: page.id });
    await recordAudit(tx, {
      orgId,
      actor: auditActor(actor),
      action: "wiki.page_restored",
      target: { type: "wiki_page", id: page.id },
      details: { slug: page.slug },
    });
    return restored;
  });
  const view = await detail(db, actor, row);
  await announce(deps, orgId, view, "restored");
  return view;
}

// ── Many pages at once, and the trash ────────────────────────────────────────

/**
 * Deleted pages stay in the trash this long, as the Drive's files do (ADR 0111); then they are gone for good. A
 * re-export, read when used: `artifacts` imports this module through a cycle, so a copy here would read it unset.
 */
export { ARTIFACT_TRASH_DAYS as WIKI_TRASH_DAYS } from "./artifacts";

/** What "Apagar" reaches: chosen pages, a folder with its subfolders, or one import. */
export type WikiBulkTarget = AppApi.WikiBulkTarget;

const inTrashWindow = () => sql`${wikiPages.deletedAt} > ${since(ARTIFACT_TRASH_DAYS).toISOString()}::timestamptz`;

function targetSql(target: WikiBulkTarget | { all: true }) {
  if ("all" in target) return sql`true`;
  if ("ids" in target) {
    const ids = target.ids.filter((id) => UUID.test(id));
    return ids.length ? inArray(wikiPages.id, ids) : sql`false`;
  }
  if ("folder" in target) {
    const folder = cleanFolder(target.folder);
    if (!folder) throw new ValidationError("Choose a folder", "wiki.folder_required");
    return sql`(${wikiPages.folder} = ${folder} or starts_with(${wikiPages.folder}, ${`${folder}/`}))`;
  }
  if ("importId" in target) return sql`${wikiPages.source}->>'importId' = ${target.importId}`;
  return sql`(${wikiPages.source}->>'type' = ${target.source.type} and ${wikiPages.source}->>'id' = ${target.source.name}
    and ${wikiPages.source}->>'importId' is null)`;
}

/**
 * The pages of `target` (live, or in the trash with `deleted`) that this person may delete or restore: pages they
 * see, not locked unless they configure the workspace, and with them on the editors' list if it has one.
 */
async function pagesToChange(
  db: Database,
  userId: string,
  orgId: string,
  target: WikiBulkTarget | { all: true },
  deleted: boolean,
) {
  const actor: WikiActor = { type: "person", userId };
  const membership = await requireWriter(db, actor, orgId);
  const rows = await db
    .select()
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.orgId, orgId),
        deleted ? inTrashWindow() : isNull(wikiPages.deletedAt),
        targetSql(target),
        visibleTo(actor),
      ),
    )
    .limit(5000);
  const admin = membership !== null && can(membership, "configure");
  const mine: PageRow[] = [];
  for (const row of rows) if ((!row.locked || admin) && (await edits(db, userId, row))) mine.push(row);
  return { mine, kept: rows.length - mine.length };
}

/** One event for many pages: every member's app reads the wiki again (a page's title may be for some only). */
async function announceMany(deps: WikiDeps, orgId: string, action: "deleted" | "restored" | "audience") {
  caches.contextPresence.delete(`${orgId}:wiki`);
  await publishOrgEvent(deps.pubsub, {
    type: "org.broadcast",
    orgId,
    event: { type: "wiki.page.updated", action, page: { id: "", restricted: true } },
  });
}

/**
 * "Apagar" for many pages (a selection, a folder with its subfolders, or one import): they go to the trash together,
 * as `deleteWikiPage` sends one. Pages this person may not delete stay where they are and are counted in `kept`.
 */
export async function deleteWikiPages(deps: WikiDeps, userId: string, orgId: string, target: WikiBulkTarget) {
  const { db } = deps;
  const { mine, kept } = await pagesToChange(db, userId, orgId, target, false);
  if (mine.length === 0) return { deleted: 0, kept };
  const ids = mine.map((p) => p.id);
  await db.transaction(async (tx) => {
    const now = new Date();
    await tx
      .update(wikiPages)
      .set({ deletedAt: now, updatedAt: now, agentContext: false })
      .where(inArray(wikiPages.id, ids));
    await tx.update(wikiLinks).set({ toPageId: null }).where(inArray(wikiLinks.toPageId, ids));
    await enqueueIndexes(tx, orgId, "wiki", ids);
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "wiki.pages_deleted",
      target: { type: "wiki", id: orgId },
      details: {
        target: "ids" in target ? { ids: target.ids.length } : target,
        count: ids.length,
        slugs: mine.slice(0, 50).map((p) => p.slug),
      },
    });
  });
  await announceMany(deps, orgId, "deleted");
  return { deleted: ids.length, kept };
}

/**
 * "Restaurar" for many pages of the trash. A page whose address a live page took since stays in the trash, in
 * `failed` with `wiki.restore_slug_taken` (rename the live one first).
 */
export async function restoreWikiPages(deps: WikiDeps, userId: string, orgId: string, ids: string[]) {
  const { db } = deps;
  const { mine, kept } = await pagesToChange(db, userId, orgId, { ids }, true);
  const failed: { id: string; title: string; code: string }[] = [];
  let restored = 0;
  await db.transaction(async (tx) => {
    for (const page of mine) {
      const [taken] = await tx
        .select({ id: wikiPages.id })
        .from(wikiPages)
        .where(and(eq(wikiPages.orgId, orgId), eq(wikiPages.slug, page.slug), isNull(wikiPages.deletedAt)));
      if (taken) {
        failed.push({ id: page.id, title: page.title, code: "wiki.restore_slug_taken" });
        continue;
      }
      const [row] = await tx
        .update(wikiPages)
        .set({ deletedAt: null, updatedAt: new Date() })
        .where(and(eq(wikiPages.id, page.id), sql`${wikiPages.deletedAt} is not null`))
        .returning();
      if (!row) continue;
      await claimLinks(tx, row);
      await enqueueIndex(tx, { orgId, kind: "wiki", sourceId: row.id });
      restored++;
    }
    if (restored > 0)
      await recordAudit(tx, {
        orgId,
        ...actingFor(userId),
        action: "wiki.pages_restored",
        target: { type: "wiki", id: orgId },
        details: { count: restored },
      });
  });
  if (restored > 0) await announceMany(deps, orgId, "restored");
  return { restored, kept, failed };
}

/**
 * "Apagar para sempre" (`ids`) or "Esvaziar lixeira" (none): pages in the trash are removed with their history now,
 * as the purge would after `WIKI_TRASH_DAYS`. Only the pages this person could restore.
 */
export async function purgeWikiPages(deps: WikiDeps, userId: string, orgId: string, ids?: string[]) {
  const { db } = deps;
  const { mine, kept } = await pagesToChange(db, userId, orgId, ids ? { ids } : { all: true }, true);
  if (mine.length === 0) return { purged: 0, kept };
  await db.transaction(async (tx) => {
    await tx.delete(wikiPages).where(
      and(
        inArray(
          wikiPages.id,
          mine.map((p) => p.id),
        ),
        sql`${wikiPages.deletedAt} is not null`,
      ),
    );
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "wiki.pages_purged",
      target: { type: "wiki", id: orgId },
      details: { count: mine.length, titles: mine.slice(0, 50).map((p) => p.title) },
    });
  });
  return { purged: mine.length, kept };
}

/** Job: pages in the trash longer than `WIKI_TRASH_DAYS` are removed with their history. */
export async function purgeDeletedWikiPages(db: Database, now = new Date()) {
  const cutoff = new Date(now.getTime() - ARTIFACT_TRASH_DAYS * 86_400_000).toISOString();
  const gone = await db
    .delete(wikiPages)
    .where(
      inArray(
        wikiPages.id,
        db
          .select({ id: wikiPages.id })
          .from(wikiPages)
          .where(sql`${wikiPages.deletedAt} is not null and ${wikiPages.deletedAt} < ${cutoff}::timestamptz`)
          .limit(500),
      ),
    )
    .returning({ id: wikiPages.id });
  return gone.length;
}

/**
 * The agents' access for many pages at once (a selection of the root's pages, say): `agentIds` only those agents read
 * them, null every agent. Who sees each page among people stays as it was. Pages this person may not change are in
 * `failed` with the reason.
 */
export async function setWikiPagesAgents(
  deps: WikiDeps,
  userId: string,
  orgId: string,
  ids: string[],
  agentIds: string[] | null,
) {
  const { db } = deps;
  await requireAudienceChooser(db, userId, orgId);
  const rows = await db
    .select()
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.orgId, orgId),
        isNull(wikiPages.deletedAt),
        targetSql({ ids }),
        visibleTo({ type: "person", userId }),
      ),
    );
  let changed = 0;
  const failed: { id: string; title: string; code: string }[] = [];
  for (const row of rows) {
    const people = row.restricted ? { roleIds: row.audienceRoleIds, userIds: row.audienceUserIds } : null;
    try {
      await setWikiPageAudience({ db }, userId, orgId, row.id, people, agentIds);
      changed++;
    } catch (e) {
      failed.push({ id: row.id, title: row.title, code: (e as { code?: string }).code ?? "error" });
    }
  }
  if (changed > 0) await announceMany(deps, orgId, "audience");
  return { changed, failed };
}

/** At most this many pages are always in the agents' context: each takes up to `WIKI_PAGE_CHARS` of every run. */
export const WIKI_CONTEXT_MAX = 3;

/**
 * "Sempre no contexto dos agentes": every run of an agent that reads the page gets it, within the wiki's budget, as
 * if the message had named it. People who edit the page may set it; at most `WIKI_CONTEXT_MAX` per workspace.
 */
export async function setWikiPageAgentContext(deps: WikiDeps, userId: string, orgId: string, ref: string, on: boolean) {
  const { db } = deps;
  const actor: WikiActor = { type: "person", userId };
  const page = await findPage(db, actor, orgId, ref);
  await requireWriter(db, actor, orgId, page);
  const row = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`wiki-context:${orgId}`}))`);
    if (on && !page.agentContext) {
      const [{ n } = { n: 0 }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(wikiPages)
        .where(and(eq(wikiPages.orgId, orgId), eq(wikiPages.agentContext, true), isNull(wikiPages.deletedAt)));
      if (n >= WIKI_CONTEXT_MAX) {
        throw new ValidationError(
          `At most ${WIKI_CONTEXT_MAX} pages are always in the agents' context`,
          "wiki.context_full",
          { max: WIKI_CONTEXT_MAX },
        );
      }
    }
    const [updated] = await tx.update(wikiPages).set({ agentContext: on }).where(eq(wikiPages.id, page.id)).returning();
    if (!updated) throw new NotFoundError("Page not found", "wiki.page_not_found");
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: on ? "wiki.page_in_context" : "wiki.page_out_of_context",
      target: { type: "wiki_page", id: page.id },
      details: { slug: page.slug },
    });
    return updated;
  });
  const view = await detail(db, actor, row);
  await announce(deps, orgId, view, "context");
  return view;
}

/** Admins lock (only admins edit) or unlock a page. */
export async function setWikiPageLock(deps: WikiDeps, userId: string, orgId: string, ref: string, locked: boolean) {
  const { db } = deps;
  const membership = await requireActiveMembership(db, userId, orgId);
  if (!can(membership, "configure")) throw new ForbiddenError("Only admins lock pages", "wiki.lock_admins_only");
  return setWikiFlag(deps, userId, orgId, ref, locked ? "locked" : "unlocked");
}

/** Pins a page to the top of the wiki (or unpins it). Members who write can do it. */
export async function setWikiPagePinned(deps: WikiDeps, userId: string, orgId: string, ref: string, pinned: boolean) {
  const { db } = deps;
  await requireWriter(db, { type: "person", userId }, orgId);
  return setWikiFlag(deps, userId, orgId, ref, pinned ? "pinned" : "unpinned");
}

async function setWikiFlag(
  deps: WikiDeps,
  userId: string,
  orgId: string,
  ref: string,
  action: "locked" | "unlocked" | "pinned" | "unpinned",
) {
  const { db } = deps;
  const actor: WikiActor = { type: "person", userId };
  const page = await findPage(db, actor, orgId, ref);
  const patch =
    action === "locked" || action === "unlocked" ? { locked: action === "locked" } : { pinned: action === "pinned" };
  const [row] = await db.update(wikiPages).set(patch).where(eq(wikiPages.id, page.id)).returning();
  if (!row) throw new NotFoundError("Page not found", "wiki.page_not_found");
  await recordAudit(db, {
    orgId,
    ...actingFor(userId),
    action: `wiki.page_${action}`,
    target: { type: "wiki_page", id: page.id },
    details: { slug: page.slug },
  });
  const view = await detail(db, actor, row);
  await announce(deps, orgId, view, action);
  return view;
}

/** People who may choose who sees a page or a folder. */
async function requireAudienceChooser(db: Database, userId: string, orgId: string) {
  const membership = await requireActiveMembership(db, userId, orgId);
  if (!(can(membership, "edit_wiki") && can(membership, "manage_roles"))) {
    throw new ForbiddenError(
      "Only people who edit the wiki and manage roles choose who sees a page",
      "wiki.audience_forbidden",
    );
  }
  return membership;
}

/** Only the roles and people of this workspace. */
async function cleanPeople(db: Executor, orgId: string, list: WikiAudience) {
  const wantedRoles = [...new Set(list.roleIds)].filter((id) => UUID.test(id));
  const wantedUsers = [...new Set(list.userIds)];
  const [roleRows, userRows] = await Promise.all([
    wantedRoles.length
      ? db
          .select({ id: orgRoles.id })
          .from(orgRoles)
          .where(and(eq(orgRoles.orgId, orgId), eq(orgRoles.kind, "custom"), inArray(orgRoles.id, wantedRoles)))
      : Promise.resolve([]),
    wantedUsers.length
      ? db
          .select({ id: organizationMembers.userId })
          .from(organizationMembers)
          .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, wantedUsers)))
      : Promise.resolve([]),
  ]);
  return { roleIds: roleRows.map((r) => r.id), userIds: userRows.map((r) => r.id) };
}

/** Only this workspace's active agents. */
async function cleanAgents(db: Executor, orgId: string, ids: string[]) {
  const wanted = [...new Set(ids)].filter((id) => UUID.test(id));
  if (wanted.length === 0) return [];
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt), inArray(agents.id, wanted)));
  return rows.map((r) => r.id);
}

/** Whether the chooser is in this list, as a person or through a role. */
async function includes(db: Executor, orgId: string, userId: string, list: { roleIds: string[]; userIds: string[] }) {
  return list.userIds.includes(userId) || (await roleHolders(db, orgId, list.roleIds)).has(userId);
}

/**
 * The columns for an audience, keeping only roles, people and agents of this workspace. Whoever sets it stays able to
 * see and edit, so nobody takes a page from themselves. `agents` or `edit` undefined keeps `keep`'s (an older app
 * doesn't send them).
 */
async function audienceCols(
  db: Executor,
  orgId: string,
  chooser: { userId: string; admin: boolean },
  audience: WikiAudience | null,
  chosen: string[] | null | undefined,
  edit: WikiEditors | undefined,
  keep: AudienceCols,
): Promise<AudienceCols> {
  const people = audience ? await cleanPeople(db, orgId, audience) : { roleIds: [], userIds: [] };
  if (audience && !chooser.admin && !(await includes(db, orgId, chooser.userId, people))) {
    throw new ValidationError(
      "Keep yourself in the audience (one of your roles, or you)",
      "wiki.audience_excludes_you",
    );
  }
  const limited = chosen === undefined ? keep.agentsLimited : chosen !== null;
  const agentIds = limited
    ? await cleanAgents(db, orgId, chosen === undefined ? keep.audienceAgentIds : (chosen ?? []))
    : [];
  const editorsChosen = edit === undefined ? keep.editorsLimited : edit.editors !== null;
  const editors = !editorsChosen
    ? { roleIds: [], userIds: [] }
    : await cleanPeople(
        db,
        orgId,
        edit === undefined
          ? { roleIds: keep.editorRoleIds, userIds: keep.editorUserIds }
          : (edit.editors ?? { roleIds: [], userIds: [] }),
      );
  if (editorsChosen && !chooser.admin && !(await includes(db, orgId, chooser.userId, editors))) {
    throw new ValidationError("Keep yourself among the people who edit", "wiki.editors_exclude_you");
  }
  const agentEditorsChosen = edit === undefined ? keep.agentEditorsLimited : edit.agentEditorIds !== null;
  const agentEditorIds = agentEditorsChosen
    ? await cleanAgents(db, orgId, edit === undefined ? keep.agentEditorIds : (edit.agentEditorIds ?? []))
    : [];
  return {
    restricted: Boolean(audience),
    audienceRoleIds: people.roleIds,
    audienceUserIds: people.userIds,
    agentsLimited: limited,
    audienceAgentIds: agentIds,
    editorsLimited: editorsChosen,
    editorRoleIds: editors.roleIds,
    editorUserIds: editors.userIds,
    agentEditorsLimited: agentEditorsChosen,
    agentEditorIds,
  };
}

/** `a` may only be narrower than the folder above it. */
async function requireInsideFolder(db: Executor, orgId: string, a: AudienceCols, rule: FolderRule | null) {
  if (!rule) return;
  if (!sameAudience(clampTo(a, rule, await heldOf(db, orgId, rule)), a)) {
    throw new ValidationError(
      "A page or subfolder can only be narrower than its folder: change the folder instead",
      "wiki.audience_wider_than_folder",
      { folder: rule.folder },
    );
  }
}

/**
 * Limits a page to an audience (or opens it again with `null`): besides administrators, only the people holding one of
 * `roleIds` and the people in `userIds` see it, with `agents` only those agents read it (`null` = every agent), and
 * `edit` says who edits among them. Who may: anyone who edits the page (ADR 0151), for who sees it; choosing agents or
 * editors takes managing roles too. Only an audience they stay in, so nobody hides a page from themselves. Inside a
 * limited folder it can only be narrower.
 */
export async function setWikiPageAudience(
  deps: WikiDeps,
  userId: string,
  orgId: string,
  ref: string,
  audience: WikiAudience | null,
  agents?: string[] | null,
  edit?: WikiEditors,
) {
  const { db } = deps;
  const actor: WikiActor = { type: "person", userId };
  const membership =
    agents === undefined && edit === undefined
      ? await requireActiveMembership(db, userId, orgId)
      : await requireAudienceChooser(db, userId, orgId);
  const page = await findPage(db, actor, orgId, ref);
  await requireWriter(db, actor, orgId, page);
  const cols = await audienceCols(
    db,
    orgId,
    { userId, admin: can(membership, "administrator") },
    audience,
    agents,
    edit,
    page,
  );
  const rule = await ruleFor(db, orgId, page.folder);
  await requireInsideFolder(db, orgId, cols, rule);
  // Saving the same choices must not turn a page's own limits into inheritance.
  const keepOwn = independent(page) && sameAudience(cols, page);
  const [row] = await db
    .update(wikiPages)
    .set({ ...cols, audienceFolder: rule && !keepOwn && sameAudience(cols, rule) ? rule.folder : null })
    .where(eq(wikiPages.id, page.id))
    .returning();
  if (!row) throw new NotFoundError("Page not found", "wiki.page_not_found");
  await recordAudit(db, {
    orgId,
    ...actingFor(userId),
    action: isLimited(cols) ? "wiki.page_restricted" : "wiki.page_opened",
    target: { type: "wiki_page", id: page.id },
    details: {
      slug: page.slug,
      roleIds: cols.audienceRoleIds,
      userIds: cols.audienceUserIds,
      agentIds: cols.agentsLimited ? cols.audienceAgentIds : null,
      editors: cols.editorsLimited ? { roleIds: cols.editorRoleIds, userIds: cols.editorUserIds } : null,
      agentEditorIds: cols.agentEditorsLimited ? cols.agentEditorIds : null,
    },
  });
  const view = await detail(db, actor, row);
  await announce(deps, orgId, view, "audience");
  return view;
}

/** The audience set on `folder` itself, and the closest one above it (for the dialog). */
export async function getWikiFolderAudience(db: Database, userId: string, orgId: string, folder: string) {
  const membership = await requireAudienceChooser(db, userId, orgId);
  const path = cleanFolder(folder);
  const rules = await db
    .select()
    .from(wikiFolderAudiences)
    .where(and(eq(wikiFolderAudiences.orgId, orgId), inArray(wikiFolderAudiences.folder, folderChain(path))));
  const closest = folderRules(rules);
  await requireInsideRule(db, { userId, admin: can(membership, "administrator") }, orgId, closest(path));
  return {
    own: folderAudienceOf(rules.find((r) => r.folder === path) ?? null),
    above: folderAudienceOf(path ? closest(parentFolder(path)) : null),
  };
}

/** A limited folder is only for people who see it, and changing it for those who edit it (and administrators). */
async function requireInsideRule(
  db: Executor,
  who: { userId: string; admin: boolean },
  orgId: string,
  rule: FolderRule | null,
) {
  if (who.admin || !rule) return;
  const list = { roleIds: rule.audienceRoleIds, userIds: rule.audienceUserIds };
  if (rule.restricted && !(await includes(db, orgId, who.userId, list))) throw noAccess();
  const editors = { roleIds: rule.editorRoleIds, userIds: rule.editorUserIds };
  if (rule.editorsLimited && !(await includes(db, orgId, who.userId, editors))) {
    throw new ForbiddenError("Only the people chosen edit this folder", "wiki.edit_limited");
  }
}

/**
 * Sets a folder's audience (both `null` opens it): it reaches the pages in it and its subfolders, and a page created
 * or moved in takes it. A page keeps its own narrower audience, cut to fit; opening a folder opens only the pages that
 * followed it. Each page holds a copy, so one condition over `wiki_pages` keeps deciding who sees what.
 */
export async function setWikiFolderAudience(
  deps: WikiDeps,
  userId: string,
  orgId: string,
  folder: string,
  audience: WikiAudience | null,
  agents: string[] | null,
  edit: WikiEditors = { editors: null, agentEditorIds: null },
) {
  const { db } = deps;
  const membership = await requireAudienceChooser(db, userId, orgId);
  const path = cleanFolder(folder);
  const chooser = { userId, admin: can(membership, "administrator") };
  const cols = await audienceCols(db, orgId, chooser, audience, agents, edit, OPEN);
  const limited = isLimited(cols);
  const changed = await db.transaction(async (tx) => {
    // One change at a time per workspace: two saves can't leave a page on a rule that was replaced.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`wiki-folders:${orgId}`}))`);
    await requireInsideRule(tx, chooser, orgId, await ruleFor(tx, orgId, path));
    if (limited) {
      if (path) await requireInsideFolder(tx, orgId, cols, await ruleFor(tx, orgId, parentFolder(path)));
      await tx
        .insert(wikiFolderAudiences)
        .values({ orgId, folder: path, ...cols, updatedById: userId })
        .onConflictDoUpdate({
          target: [wikiFolderAudiences.orgId, wikiFolderAudiences.folder],
          set: { ...cols, updatedById: userId, updatedAt: new Date() },
        });
    } else {
      await tx
        .delete(wikiFolderAudiences)
        .where(and(eq(wikiFolderAudiences.orgId, orgId), eq(wikiFolderAudiences.folder, path)));
    }
    const count = await reapplyFolder(tx, orgId, path);
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: limited ? "wiki.folder_restricted" : "wiki.folder_opened",
      target: { type: "wiki_folder", id: path },
      details: {
        roleIds: cols.audienceRoleIds,
        userIds: cols.audienceUserIds,
        agentIds: cols.agentsLimited ? cols.audienceAgentIds : null,
        editors: cols.editorsLimited ? { roleIds: cols.editorRoleIds, userIds: cols.editorUserIds } : null,
        agentEditorIds: cols.agentEditorsLimited ? cols.agentEditorIds : null,
        pages: count,
      },
    });
    return count;
  });
  caches.contextPresence.delete(`${orgId}:wiki`);
  // No page in it: this reaches every member, and the folder's name may be for some of them only.
  await publishOrgEvent(deps.pubsub, {
    type: "org.broadcast",
    orgId,
    event: { type: "wiki.page.updated", action: "audience", page: { id: "", restricted: true } },
  });
  return { folder: path, pages: changed };
}

/** After `path` changed: its subfolders' audiences and every page under it, deleted ones too, follow. */
async function reapplyFolder(tx: Executor, orgId: string, path: string) {
  // The root ("") holds every page and folder.
  const under = path
    ? sql`(${wikiPages.folder} = ${path} or starts_with(${wikiPages.folder}, ${`${path}/`}))`
    : sql`true`;
  const rules = await tx.select().from(wikiFolderAudiences).where(eq(wikiFolderAudiences.orgId, orgId));
  const closest = folderRules(rules);
  const holders = new Map<string, { audience: Set<string>; editors: Set<string> }>();
  const heldBy = async (rule: FolderRule) => {
    const known = holders.get(rule.id);
    if (known) return known;
    const held = await heldOf(tx, orgId, rule);
    holders.set(rule.id, held);
    return held;
  };
  // Closest to `path` first, so a subfolder is cut to its already-cut parent.
  const nested = rules
    .filter((r) => (path ? r.folder.startsWith(`${path}/`) : r.folder !== ""))
    .sort((a, b) => a.folder.split("/").length - b.folder.split("/").length);
  for (const rule of nested) {
    const above = closest(parentFolder(rule.folder));
    if (!above) continue;
    const kept = clampTo(rule, above, await heldBy(above));
    if (sameAudience(kept, rule)) continue;
    Object.assign(rule, kept);
    await tx.update(wikiFolderAudiences).set(kept).where(eq(wikiFolderAudiences.id, rule.id));
  }
  const pages = await tx
    .select({
      id: wikiPages.id,
      folder: wikiPages.folder,
      audienceFolder: wikiPages.audienceFolder,
      ...colsOf(wikiPages),
    })
    .from(wikiPages)
    .where(and(eq(wikiPages.orgId, orgId), under))
    .for("update");
  const groups = new Map<FolderRule | null, string[]>();
  let changed = 0;
  for (const page of pages) {
    const rule = closest(page.folder);
    // Equality after a change of folder policy does not transfer ownership.
    // Reopening the folder must leave a page's own limits intact (ADR 0023).
    if (independent(page)) {
      if (!rule) continue;
      const kept = clampTo(page, rule, await heldBy(rule));
      if (sameAudience(kept, page)) continue;
      await tx.update(wikiPages).set(kept).where(eq(wikiPages.id, page.id));
    } else {
      if (page.audienceFolder === (rule?.folder ?? null) && sameAudience(rule ?? OPEN, page)) continue;
      const group = groups.get(rule);
      if (group) group.push(page.id);
      else groups.set(rule, [page.id]);
    }
    changed++;
  }
  for (const [rule, ids] of groups) {
    await tx
      .update(wikiPages)
      .set({ ...colsOf(rule ?? OPEN), audienceFolder: rule?.folder ?? null })
      .where(and(eq(wikiPages.orgId, orgId), inArray(wikiPages.id, ids)));
  }
  return changed;
}

// ── Reads ────────────────────────────────────────────────────────────────────

export async function getWikiPage(db: Database, actor: WikiActor, orgId: string, ref: string) {
  await requireReader(db, actor, orgId);
  return detail(db, actor, await findPage(db, actor, orgId, ref));
}

/** Pages (no bodies): all of them, or by folder (and its subfolders), tag or title words; most recent first. */
export async function listWikiPages(
  db: Database,
  actor: WikiActor,
  orgId: string,
  filters: { folder?: string; tag?: string; q?: string; deleted?: boolean; limit?: number } = {},
): Promise<WikiPageSummary[]> {
  await requireReader(db, actor, orgId);
  const folder = filters.folder !== undefined ? cleanFolder(filters.folder) : undefined;
  const q = filters.q?.trim();
  const rows = await db
    .select()
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.orgId, orgId),
        filters.deleted ? inTrashWindow() : isNull(wikiPages.deletedAt),
        folder !== undefined && folder !== ""
          ? or(eq(wikiPages.folder, folder), sql`${wikiPages.folder} like ${`${folder.replace(/[%_\\]/g, "\\$&")}/%`}`)
          : undefined,
        filters.tag ? sql`${filters.tag.trim().replace(/^#/, "").toLowerCase()} = any(${wikiPages.tags})` : undefined,
        q ? sql`${wikiPages.title} ilike ${`%${q.replace(/[%_\\]/g, "\\$&")}%`}` : undefined,
        visibleTo(actor),
      ),
    )
    .orderBy(filters.deleted ? desc(wikiPages.deletedAt) : desc(wikiPages.updatedAt))
    .limit(Math.min(filters.limit ?? 2000, 5000));
  return summaries(db, rows);
}

/** Folders and tags with counts, plus the latest pages (the sidebar). */
export async function wikiTree(db: Database, actor: WikiActor, orgId: string) {
  const pages = await listWikiPages(db, actor, orgId);
  const folders = new Map<string, number>();
  const tags = new Map<string, number>();
  for (const p of pages) {
    const parts = p.folder ? p.folder.split("/") : [];
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join("/");
      folders.set(path, (folders.get(path) ?? 0) + 1);
    }
    for (const t of p.tags) tags.set(t, (tags.get(t) ?? 0) + 1);
  }
  return {
    pages,
    folders: [...folders].map(([path, count]) => ({ path, count })).sort((a, b) => a.path.localeCompare(b.path)),
    tags: [...tags]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)),
    recent: pages.slice(0, 10),
  };
}

/** Title autocomplete for `[[`: titles starting with the text first, then containing it. */
export async function suggestWikiPages(db: Database, actor: WikiActor, orgId: string, text: string, limit = 10) {
  await requireReader(db, actor, orgId);
  const q = text.trim().split("/").pop()?.trim() ?? "";
  const esc = q.replace(/[%_\\]/g, "\\$&");
  const rows = await db
    .select()
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.orgId, orgId),
        isNull(wikiPages.deletedAt),
        q
          ? or(sql`${wikiPages.title} ilike ${`%${esc}%`}`, sql`${wikiPages.slug} like ${`%${wikiSlug(q) || esc}%`}`)
          : undefined,
        visibleTo(actor),
      ),
    )
    .orderBy(
      ...(q ? [sql`case when ${wikiPages.title} ilike ${`${esc}%`} then 0 else 1 end`] : []),
      desc(wikiPages.updatedAt),
    )
    .limit(Math.min(limit, 50));
  return summaries(db, rows);
}

// The list shows up to 500 versions. Reading their bodies here can transfer 100 million characters.
const { body: _body, folder: _folder, tags: _tags, ...versionFields } = getTableColumns(wikiPageVersions);
function versionInfo(v: Omit<typeof wikiPageVersions.$inferSelect, "body" | "folder" | "tags">): WikiVersionView {
  return {
    version: v.version,
    title: v.title,
    at: v.createdAt.toISOString(),
    author: wikiAuthor(v.authorType, v.authorId, v.requestedByUserId),
    note: v.note || null,
    ...(v.note ? wikiNoteDetail(v.note) : null),
  };
}

export async function listWikiVersions(db: Database, actor: WikiActor, orgId: string, ref: string) {
  await requireReader(db, actor, orgId);
  const page = await findPage(db, actor, orgId, ref);
  const rows = await db
    .select(versionFields)
    .from(wikiPageVersions)
    .where(eq(wikiPageVersions.pageId, page.id))
    .orderBy(desc(wikiPageVersions.version))
    .limit(500);
  return rows.map(versionInfo);
}

async function versionsOf(db: Database, actor: WikiActor, orgId: string, ref: string, numbers: number[]) {
  await requireReader(db, actor, orgId);
  const page = await findPage(db, actor, orgId, ref);
  const rows = await db
    .select()
    .from(wikiPageVersions)
    .where(and(eq(wikiPageVersions.pageId, page.id), inArray(wikiPageVersions.version, numbers)));
  return (version: number) => {
    const v = rows.find((r) => r.version === version);
    if (!v) throw new NotFoundError("Version not found", "wiki.version_not_found");
    return v;
  };
}

export async function getWikiVersion(db: Database, actor: WikiActor, orgId: string, ref: string, version: number) {
  const at = await versionsOf(db, actor, orgId, ref, [version]);
  const v = at(version);
  return { ...versionInfo(v), body: v.body, folder: v.folder, tags: v.tags };
}

/** What changed between two versions: lines and a unified patch. */
export async function diffWikiVersions(
  db: Database,
  actor: WikiActor,
  orgId: string,
  ref: string,
  from: number,
  to: number,
) {
  const at = await versionsOf(db, actor, orgId, ref, [from, to]);
  const a = at(from),
    b = at(to);
  const lines = diffLines(a.body, b.body);
  return {
    from,
    to,
    titleChanged: a.title !== b.title ? { from: a.title, to: b.title } : null,
    added: lines.filter((l) => l.type === "add").length,
    removed: lines.filter((l) => l.type === "del").length,
    lines,
    patch: unifiedPatch(lines, `v${from}`, `v${to}`),
  };
}

export type DiffLine = { type: "same" | "add" | "del"; text: string };

/** Line diff (longest common subsequence; large texts fall back to prefix/suffix trimming). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const { start, endA, endB } = diffBounds(a, b);
  const head = a.slice(0, start).map((text): DiffLine => ({ type: "same", text }));
  const tail = a.slice(endA).map((text): DiffLine => ({ type: "same", text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const middle: DiffLine[] =
    x.length * y.length > 4_000_000
      ? [...x.map((text): DiffLine => ({ type: "del", text })), ...y.map((text): DiffLine => ({ type: "add", text }))]
      : compareLines(x, y).map(({ kind, text }) => ({ type: kind, text }));
  return [...head, ...middle, ...tail];
}

/** A unified patch (3 lines of context) from `diffLines`. */
export function unifiedPatch(lines: DiffLine[], fromName: string, toName: string) {
  const changed = lines.map((l, i) => (l.type !== "same" ? i : -1)).filter((i) => i >= 0);
  if (changed.length === 0) return "";
  const out = [`--- ${fromName}`, `+++ ${toName}`];
  let k = 0,
    cursor = 0,
    aLine = 1,
    bLine = 1;
  while (k < changed.length) {
    const first = changed[k] as number;
    let last = first;
    while (k + 1 < changed.length && (changed[k + 1] as number) - last <= 6) last = changed[++k] as number;
    k++;
    const from = Math.max(0, first - 3);
    const to = Math.min(lines.length, last + 4);
    while (cursor < from) {
      const line = lines[cursor++];
      if (line?.type !== "add") aLine++;
      if (line?.type !== "del") bLine++;
    }
    const hunk = lines.slice(from, to);
    const aCount = hunk.filter((l) => l.type !== "add").length;
    const bCount = hunk.filter((l) => l.type !== "del").length;
    out.push(`@@ -${aLine},${aCount} +${bLine},${bCount} @@`);
    for (const l of hunk) out.push(`${l.type === "add" ? "+" : l.type === "del" ? "-" : " "}${l.text}`);
  }
  return `${out.join("\n")}\n`;
}

/** Pages and their links (only between existing pages); `unresolved` lists links to pages not written yet. */
export async function wikiGraph(db: Database, actor: WikiActor, orgId: string) {
  await requireReader(db, actor, orgId);
  const [pages, links] = await Promise.all([
    db
      .select({
        id: wikiPages.id,
        slug: wikiPages.slug,
        title: wikiPages.title,
        folder: wikiPages.folder,
        tags: wikiPages.tags,
        createdByType: wikiPages.createdByType,
        createdById: wikiPages.createdById,
        source: wikiPages.source,
      })
      .from(wikiPages)
      .where(and(eq(wikiPages.orgId, orgId), isNull(wikiPages.deletedAt), visibleTo(actor)))
      .limit(5000),
    db
      .select({ from: wikiLinks.fromId, to: wikiLinks.toPageId, toSlug: wikiLinks.toSlug })
      .from(wikiLinks)
      .where(and(eq(wikiLinks.orgId, orgId), eq(wikiLinks.fromType, "page")))
      .limit(50_000),
  ]);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const edges: { from: string; to: string }[] = [];
  const unresolved: { from: string; toSlug: string }[] = [];
  for (const l of links) {
    const from = byId.get(l.from);
    if (!from) continue;
    if (l.to && !byId.has(l.to)) continue; // a page the reader doesn't see
    const to = l.to ? byId.get(l.to) : undefined;
    if (to) {
      if (to.id !== from.id) edges.push({ from: from.slug, to: to.slug });
    } else unresolved.push({ from: from.slug, toSlug: l.toSlug });
  }
  return {
    nodes: pages.map((p) => ({
      id: p.id,
      slug: p.slug,
      title: p.title,
      folder: p.folder,
      tags: p.tags,
      agentId: p.createdByType === "agent" ? p.createdById : null,
      sourceType: p.source?.type ?? null,
    })),
    edges,
    unresolved,
  };
}

/** Wiki search: hybrid search when available, else title and body words. */
export async function searchWiki(deps: WikiDeps, actor: WikiActor, orgId: string, text: string, limit = 8) {
  await requireReader(deps.db, actor, orgId);
  return searchPages(deps, actor, orgId, text, limit);
}

/**
 * With `minTextRank` (a run's context) only pages that pass it: the index's answer stands even when empty or failed.
 * Otherwise the word match below answers when the index can't.
 */
async function searchPages(
  deps: WikiDeps,
  actor: WikiActor,
  orgId: string,
  text: string,
  limit: number,
  minTextRank?: number,
): Promise<PageRow[]> {
  const q = text.trim();
  if (!q) return [];
  if (deps.search) {
    const hits = await searchVisible(deps.search, {
      orgId,
      text: q.slice(0, 500),
      visibleChannelIds: [],
      kinds: ["wiki"],
      limit,
      match: "any",
      minTextRank,
    }).catch(() => null);
    if (minTextRank !== undefined && !hits?.length) return [];
    if (hits && hits.length > 0) {
      const rows = await deps.db
        .select()
        .from(wikiPages)
        .where(
          and(
            eq(wikiPages.orgId, orgId),
            isNull(wikiPages.deletedAt),
            inArray(
              wikiPages.id,
              hits.map((h) => h.sourceId),
            ),
            visibleTo(actor),
          ),
        );
      const rank = new Map(hits.map((h, i) => [h.sourceId, i]));
      return rows.sort((a, b) => (rank.get(a.id) ?? 99) - (rank.get(b.id) ?? 99));
    }
  }
  // Without the index nothing measures relevance: a run's context gets no page rather than any page with a word.
  if (minTextRank !== undefined) return [];
  const words = contentWords(q, 8);
  if (words.length === 0) return [];
  const match = or(
    ...words.map((w) => {
      const like = `%${w.replace(/[%_\\]/g, "\\$&")}%`;
      return or(sql`${wikiPages.title} ilike ${like}`, sql`${wikiPages.body} ilike ${like}`);
    }),
  );
  return deps.db
    .select()
    .from(wikiPages)
    .where(and(eq(wikiPages.orgId, orgId), isNull(wikiPages.deletedAt), match, visibleTo(actor)))
    .orderBy(desc(wikiPages.updatedAt))
    .limit(limit);
}

// ── "Save to wiki" ─────────────────────────────────────────────────────────────

export type WikiSaveSource = { kind: "message"; channelId: string; messageId: string };

/** The text of a message, with a line saying where it came from. */
async function sourceBlock(deps: WikiDeps, userId: string, orgId: string, source: WikiSaveSource) {
  const { db } = deps;
  await requireChannelAccess(db, userId, orgId, source.channelId);
  const m = await getMessage(db, orgId, source.messageId);
  if (!m || m.deletedAt || m.channelId !== source.channelId)
    throw new NotFoundError("Message not found", "message.not_found");
  const [[channel], [author]] = await Promise.all([
    db.select({ name: channels.name, kind: channels.kind }).from(channels).where(eq(channels.id, m.channelId)),
    m.authorType === "agent" && m.authorAgentId
      ? db.select({ name: agents.name }).from(agents).where(eq(agents.id, m.authorAgentId))
      : m.authorUserId
        ? db.select({ name: users.name }).from(users).where(eq(users.id, m.authorUserId))
        : Promise.resolve([]),
  ]);
  const where = channel?.kind === "dm" ? "a DM" : `#${channel?.name ?? "channel"}`;
  const date = m.createdAt.toISOString().slice(0, 10);
  return {
    text: `${m.body.trim()}\n\n_Saved from a message by ${author?.name ?? "someone"} in ${where} (${date})._`,
    source: { type: "message", id: m.id, channelId: m.channelId },
    title:
      m.body
        .split("\n")[0]
        ?.replace(/[#*_`[\]|]/g, "")
        .trim()
        .slice(0, 80) || "Note",
  };
}

/** "Save to wiki": appends the message to a page, with where it came from. */
export async function appendSourceToWiki(
  deps: WikiDeps,
  userId: string,
  orgId: string,
  ref: string,
  input: { source: WikiSaveSource; text?: string; section?: string | null },
) {
  const block = await sourceBlock(deps, userId, orgId, input.source);
  const text = input.text?.trim() ? `${input.text.trim()}\n\n${block.text.split("\n").at(-1)}` : block.text;
  return appendToWikiPage(deps, { type: "person", userId }, orgId, ref, {
    text,
    section: input.section,
    note: "saved a message",
  });
}

/** "Save to wiki" on a new page: the message becomes the page, with its source. */
export async function createPageFromSource(
  deps: WikiDeps,
  userId: string,
  orgId: string,
  input: { source: WikiSaveSource; title?: string; folder?: string; tags?: string[] },
) {
  const block = await sourceBlock(deps, userId, orgId, input.source);
  return createWikiPage(
    deps,
    { type: "person", userId },
    orgId,
    {
      title: input.title?.trim() || block.title,
      body: block.text,
      folder: input.folder,
      tags: input.tags,
      source: block.source,
      note: "created from a message",
    },
    { allowDuplicate: true },
  );
}

// ── Agents' context ──────────────────────────────────────────────────────────

/**
 * Wiki pages relevant to the trigger message, for the run's prompt (a trusted
 * source written by the team). The message's `[[…]]`, then the channel topic's,
 * then pages marked "Sempre no contexto" come first, then the search's matches that
 * pass `WIKI_MIN_RANK`. An org without a wiki costs one cached lookup.
 */
export async function retrieveWikiForRun(
  deps: WikiDeps,
  input: { orgId: string; text: string; channelText?: string; budgetChars?: number; reader: () => Promise<WikiActor> },
): Promise<{ text: string; pageIds: string[]; held: boolean }> {
  const { db } = deps;
  const known = (await caches.contextPresence.getOrLoad(`${input.orgId}:wiki`, async () => {
    const [[row], always] = await Promise.all([
      db
        .select({ id: wikiPages.id })
        .from(wikiPages)
        .where(and(eq(wikiPages.orgId, input.orgId), isNull(wikiPages.deletedAt)))
        .limit(1),
      db
        .select({ id: wikiPages.id })
        .from(wikiPages)
        .where(and(eq(wikiPages.orgId, input.orgId), eq(wikiPages.agentContext, true), isNull(wikiPages.deletedAt)))
        .orderBy(asc(wikiPages.title))
        .limit(WIKI_CONTEXT_MAX),
    ]);
    return { any: Boolean(row), always: always.map((r) => r.id) };
  })) as { any: boolean; always: string[] };
  const channelLinks = parseWikiLinks(input.channelText ?? "");
  const q = input.text.trim();
  if (!known.any || (!q && channelLinks.length === 0 && known.always.length === 0))
    return { text: "", pageIds: [], held: false };
  const linked = parseWikiLinks(input.text);
  const slugs = [...linked, ...channelLinks].map((l) => l.slug);
  // Neither slug resolution nor index search depends on the actor: run them concurrently
  // (and overlap `known.always` row loading when there are no slugs to resolve first).
  const [resolved, rawHits, alwaysRows] = await Promise.all([
    slugs.length
      ? pagesBySlug(db, input.orgId, slugs)
      : Promise.resolve(new Map<string, { id: string; slug: string; title: string; restricted: boolean }>()),
    deps.search && q
      ? searchVisible(deps.search, {
          orgId: input.orgId,
          text: q.slice(0, 500),
          visibleChannelIds: [],
          kinds: ["wiki"],
          limit: 5,
          match: "any",
          minTextRank: WIKI_MIN_RANK,
        }).catch(() => null)
      : Promise.resolve(null),
    slugs.length === 0 && known.always.length > 0
      ? db
          .select()
          .from(wikiPages)
          .where(
            and(eq(wikiPages.orgId, input.orgId), isNull(wikiPages.deletedAt), inArray(wikiPages.id, known.always)),
          )
      : Promise.resolve(null),
  ]);
  const namedLinks = linked.flatMap((l) => resolved.get(l.slug)?.id ?? []);
  const channelNamed = channelLinks.flatMap((l) => resolved.get(l.slug)?.id ?? []);
  // The message, then the topic, then "Sempre no contexto": one budget, each page only once.
  const named = [...new Set([...namedLinks, ...channelNamed, ...known.always])];
  const hitIds = rawHits?.length ? [...new Set(rawHits.map((h) => h.sourceId))] : [];
  const allIds = [...new Set([...named, ...hitIds])];
  if (allIds.length === 0) return { text: "", pageIds: [], held: false };
  const alreadyQueried = alwaysRows ? new Set(known.always) : null;
  const missingIds = alreadyQueried ? allIds.filter((id) => !alreadyQueried.has(id)) : allIds;
  // When a linked or always-in-context page is already known to be limited, overlap `input.reader()` with row loading.
  const needsActorHint =
    [...resolved.values()].some((r) => r.restricted) || (alwaysRows?.some((p) => !isOpenWikiPage(p)) ?? false);
  const [missingRows, prefetchedActor] = await Promise.all([
    missingIds.length
      ? db
          .select()
          .from(wikiPages)
          .where(and(eq(wikiPages.orgId, input.orgId), isNull(wikiPages.deletedAt), inArray(wikiPages.id, missingIds)))
      : Promise.resolve([] as PageRow[]),
    needsActorHint ? input.reader() : Promise.resolve(null),
  ]);
  const byId = new Map<string, PageRow>();
  if (alwaysRows) for (const p of alwaysRows) byId.set(p.id, p);
  for (const p of missingRows) byId.set(p.id, p);
  if (byId.size === 0) return { text: "", pageIds: [], held: false };
  // Unrestricted, non-agent-limited pages always satisfy `visibleTo(wide)` and `visibleTo(actor)`:
  // skip `input.reader()` and the 3-subquery `wikiPageRunVisibleSql` check when none are limited.
  const limitedIds: string[] = [];
  const wideSeen = new Set<string>();
  const seen = new Set<string>();
  for (const p of byId.values()) {
    if (isOpenWikiPage(p)) {
      wideSeen.add(p.id);
      seen.add(p.id);
    } else {
      limitedIds.push(p.id);
    }
  }
  if (limitedIds.length > 0) {
    const actor = prefetchedActor ?? (await input.reader());
    const wide = withoutConversation(actor);
    if (actor.type === "agent" && actor.requestedByUserId && actor.channelId) {
      const visRows = await db
        .select({ id: wikiPages.id, seen: sql<boolean>`(${visibleTo(actor)})` })
        .from(wikiPages)
        .where(and(inArray(wikiPages.id, limitedIds), visibleTo(wide)));
      for (const r of visRows) {
        wideSeen.add(r.id);
        if (r.seen === true || (r.seen as unknown) === "t") seen.add(r.id);
      }
    } else {
      for (const id of await visibleIds(db, actor, limitedIds)) {
        wideSeen.add(id);
        seen.add(id);
      }
    }
  }
  const namedRows = named.flatMap((id) => (wideSeen.has(id) ? (byId.get(id) ?? []) : []));
  const hits = hitIds.flatMap((id) => (wideSeen.has(id) ? (byId.get(id) ?? []) : []));
  const namedLinkSet = new Set(namedLinks);
  // What the message names, or the best match, kept from this conversation only: it goes to the person's DM. A page
  // named only by the topic or always in context that this conversation may not read just stays out.
  const held = [...namedRows.filter((p) => namedLinkSet.has(p.id)), ...hits.slice(0, 1)].some((p) => !seen.has(p.id));
  const namedSet = new Set(named);
  const namedSeen = namedRows.filter((p) => seen.has(p.id));
  const found = hits.filter((p) => seen.has(p.id));
  const budget = input.budgetChars ?? 6000;
  const lines: string[] = [];
  const ids: string[] = [];
  const emitted = new Set<string>();
  let used = 0;
  let focus: ReturnType<typeof memoryFocus> | undefined;
  // Context on demand (ADR 0043): pages the message names and the best match go in (cut at `WIKI_PAGE_CHARS`);
  // the other matches only as an index line, read with read_wiki_page when the run needs them.
  const full = new Set([...namedSeen.map((p) => p.id), ...found.slice(0, 1).map((p) => p.id)]);
  for (const p of [...namedSeen, ...found]) {
    if (emitted.has(p.id)) continue;
    const room = Math.min(full.has(p.id) ? WIKI_PAGE_CHARS : WIKI_INDEX_CHARS, budget - used);
    if (room < 120) break;
    const body = p.body.trim();
    const where = `${p.folder ? `${p.folder}/` : ""}${p.slug}, v${p.version}`;
    // Curated pages keep their opening instructions. For an automatic hit, give the passage that matched.
    let text: string;
    if (full.has(p.id)) {
      let excerpt = body;
      if (body.length > room) {
        if (namedSet.has(p.id)) {
          excerpt = `${cutText(body, room)}\n[… continues: read it with read_wiki_page]`;
        } else {
          if (!focus) focus = memoryFocus(input.text);
          excerpt = `${focus.excerpt(redactForReview(body), room)}\n[Excerpt. Full page with read_wiki_page]`;
        }
      }
      text = `## [[${p.title}]] (${where})\n${excerpt}`;
    } else {
      text = `- [[${p.title}]] (${where}): ${cutText(body.replace(/\s+/g, " "), room)}${body.length > room ? "… [read it with read_wiki_page]" : ""}`;
    }
    lines.push(text);
    ids.push(p.id);
    emitted.add(p.id);
    used += text.length;
  }
  return { text: lines.join("\n\n"), pageIds: ids, held };
}

/** The same reader away from any conversation: the agent and the person only. */
const withoutConversation = (actor: WikiActor): WikiActor =>
  actor.type === "agent" && actor.requestedByUserId ? { ...actor, channelId: null } : actor;

/**
 * Whether only the conversation keeps `actor` from this page: the agent and the person behind it may read it, the
 * others there may not. Never says what the page is.
 */
export async function wikiPageHeld(db: Database, actor: WikiActor, orgId: string, ref: string) {
  const row = await findAnyPage(db, orgId, ref).catch(() => null);
  if (!row) return false;
  return (
    !(await visibleIds(db, actor, [row.id])).has(row.id) &&
    (await visibleIds(db, withoutConversation(actor), [row.id])).has(row.id)
  );
}

/** `searchWiki` for a run: what it may read, and whether the best match is kept from this conversation only. */
export async function searchWikiForRun(deps: WikiDeps, actor: WikiActor, orgId: string, text: string, limit = 8) {
  const hits = await searchWiki(deps, withoutConversation(actor), orgId, text, limit);
  const limitedIds = hits.filter((p) => !isOpenWikiPage(p)).map((p) => p.id);
  const limitedSeen = limitedIds.length ? await visibleIds(deps.db, actor, limitedIds) : null;
  const isSeen = (p: PageRow) => isOpenWikiPage(p) || (limitedSeen?.has(p.id) ?? false);
  const best = hits[0];
  return { pages: hits.filter(isSeen), held: Boolean(best && !isSeen(best)) };
}

/** What a search over everything hands an agent: wiki hits only for pages this run may read. */
export async function wikiHitsForAgent<T extends { kind: string; sourceId: string }>(
  db: Executor,
  actor: WikiActor,
  hits: T[],
): Promise<T[]> {
  const ids = hits.filter((h) => h.kind === "wiki").map((h) => h.sourceId);
  if (ids.length === 0) return hits;
  const seen = await visibleIds(db, actor, ids);
  return hits.filter((h) => h.kind !== "wiki" || seen.has(h.sourceId));
}

/**
 * A run's context takes a page only when its matches' density (`SearchQuery.minTextRank`) reaches this, and it matches
 * two of the message's words or one in its title: about one match every 40 words. Measured on a 200-page pt-BR vault
 * (`test/wiki-corpus.ts`): pages about the question pass at 0.003 and up, long pages that mention it in passing stay
 * under 0.002, and a message that shares one word with a page gets nothing.
 */
// ponytail: one fixed floor calibrated on pt/en pages; make it per-workspace if a wiki needs it looser.
const WIKI_MIN_RANK = 0.0025;

/** A page the run's message names, or its best match, goes in up to this much (ADR 0043). */
const WIKI_PAGE_CHARS = 1500;
/** Any other match goes in as one index line this long. */
const WIKI_INDEX_CHARS = 200;

// ── Search index ─────────────────────────────────────────────────────────────

registerTable(
  "wiki",
  wikiPages,
  (p) => ({
    channelIds: [],
    title: `${p.folder ? `${p.folder}/` : ""}${p.title}`,
    body: [p.tags.length ? `#${p.tags.join(" #")}` : "", p.body].filter(Boolean).join("\n").slice(0, 20_000),
  }),
  isNull(wikiPages.deletedAt),
);
