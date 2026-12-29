import { and, type Executor, eq, inArray, isNull, or, type SQL, schema, sql, textArray } from "@dougbot/db";
import { wikiSlug } from "@dougbot/ui/markdown";
import { maySql } from "./permissions";

const { wikiPages, wikiLinks, channels, channelMembers, organizationMembers } = schema;

/** One `[[…]]` in a text: `[[Title]]`, `[[Folder/Title|text]]`, `[[Page#section]]`. */
export interface WikiLinkRef {
  /** What was written before `|`, e.g. `Processos/Deploy#Rollback`. */
  target: string;
  /** The page part (no section). */
  title: string;
  section: string | null;
  /** What to show (after `|`, else the title). */
  label: string;
  /** The page it points to (the leaf title, slugified). */
  slug: string;
}

/** A resolved link, as messages carry it in `meta.wikiLinks`. */
export interface ResolvedWikiLink {
  target: string;
  label: string;
  section: string | null;
  slug: string;
  /** The page's title when it exists (never for a restricted page: the link shows what was written). */
  title: string | null;
  exists: boolean;
  /** The page is limited to an audience: the app shows a locked link, and opening it says who may not see it. */
  restricted?: true;
}

/**
 * Whether the person `userId` sees a wiki page, as a condition over `wiki_pages` (ADR 0023 addendum, ADR 0151): an open
 * page, or a restricted one they administer the workspace of, hold one of its audience roles or are named in. `userId`
 * may be a column, to ask it for every row of another table.
 */
export function wikiPageVisibleSql(userId: string | SQL) {
  return sql<boolean>`(not ${wikiPages.restricted} or ${userId} = any(${wikiPages.audienceUserIds})
    or ${maySql(wikiPages.orgId, userId, "administrator")}
    or exists (select 1 from organization_member_roles vr
      where vr.org_id = ${wikiPages.orgId} and vr.user_id = ${userId} and vr.role_id = any(${wikiPages.audienceRoleIds})))`;
}

/**
 * Whether the agent `agentId` reads a wiki page, as a condition over `wiki_pages`: every page but one limited to other
 * agents. `agentId` may be a column, to ask it for every row of another table.
 */
export function wikiPageAgentVisibleSql(agentId: string | SQL) {
  return sql<boolean>`(not ${wikiPages.agentsLimited} or ${agentId} = any(${wikiPages.audienceAgentIds}))`;
}

/** Whose eyes an agent's work reaches: the agent, the person behind it, and who reads the conversation it answers in. */
export interface WikiRun {
  agentId: string;
  /** Null when nobody is behind it: no limited page is read for nobody. */
  personId: string | null;
  channelId: string | null;
}

/**
 * Whether a run may read a wiki page, as a condition over `wiki_pages` (ADR 0023 addendum): only when the agent, the
 * person behind the run and everyone who reads its conversation all see it. An agent's output reaches them, so this is
 * checked before the text ever reaches the agent, and a page that fails is simply not there. A public channel is
 * read by the whole workspace, members of it or not.
 */
export function wikiPageRunVisibleSql(run: WikiRun) {
  const parts = [
    wikiPageAgentVisibleSql(run.agentId),
    run.personId ? wikiPageVisibleSql(run.personId) : sql`not ${wikiPages.restricted}`,
  ];
  if (run.channelId) {
    const inChannel = eq(channelMembers.channelId, run.channelId);
    parts.push(
      sql`not exists (select 1 from ${channelMembers} where ${inChannel} and ${channelMembers.userId} is not null
        and not ${wikiPageVisibleSql(sql`${channelMembers.userId}`)})`,
      sql`not exists (select 1 from ${channelMembers} where ${inChannel} and ${channelMembers.agentId} is not null
        and not ${wikiPageAgentVisibleSql(sql`${channelMembers.agentId}`)})`,
      sql`not exists (select 1 from ${channels}
        join ${organizationMembers} on ${organizationMembers.orgId} = ${channels.orgId}
        where ${channels.id} = ${run.channelId}
        and ${channels.kind} = 'channel' and ${channels.visibility} = 'public'
        and not ${wikiPageVisibleSql(sql`${organizationMembers.userId}`)})`,
    );
  }
  return and(...parts) as SQL<unknown>;
}

/** Of these page ids, the ones `userId` sees. */
export async function visibleWikiPageIds(db: Executor, userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: wikiPages.id })
    .from(wikiPages)
    .where(and(inArray(wikiPages.id, [...new Set(ids)]), wikiPageVisibleSql(userId)));
  return new Set(rows.map((r) => r.id));
}

export { wikiSlug };

/** `[[…]]`, but not an Obsidian embed `![[file.png]]` (an attachment, not a link). */
const LINK = /(?<!!)\[\[([^[\]\n]+)\]\]/g;

/** The `[[…]]` links of a markdown text (code blocks and inline code are skipped), first occurrence of each. */
export function parseWikiLinks(text: string): WikiLinkRef[] {
  if (!text.includes("[[")) return [];
  const clean = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  const out: WikiLinkRef[] = [];
  const seen = new Set<string>();
  for (const m of clean.matchAll(LINK)) {
    const inner = m[1] ?? "";
    const bar = inner.indexOf("|");
    const target = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
    const hash = target.indexOf("#");
    const title = (hash >= 0 ? target.slice(0, hash) : target).trim();
    const section = hash >= 0 ? target.slice(hash + 1).trim() || null : null;
    const label = (bar >= 0 ? inner.slice(bar + 1) : "").trim() || title;
    const slug = wikiSlug(title);
    if (!slug || seen.has(`${slug}#${section ?? ""}`)) continue;
    seen.add(`${slug}#${section ?? ""}`);
    out.push({ target, title, section, label, slug });
    if (out.length >= 100) break;
  }
  return out;
}

/** Live pages for these slugs (current slug or an earlier one), by requested slug. */
export async function pagesBySlug(db: Executor, orgId: string, slugs: string[]) {
  const wanted = new Set(slugs.filter(Boolean));
  const out = new Map<string, { id: string; slug: string; title: string; restricted: boolean }>();
  if (!wanted.size) return out;
  const keys = textArray([...wanted]);
  const rows = await db
    .select({
      id: wikiPages.id,
      slug: wikiPages.slug,
      title: wikiPages.title,
      aliases: wikiPages.aliases,
      restricted: wikiPages.restricted,
    })
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.orgId, orgId),
        isNull(wikiPages.deletedAt),
        or(sql`${wikiPages.slug} = any(${keys})`, sql`${wikiPages.aliases} && ${keys}`),
      ),
    );
  // A current slug wins over another page's old one.
  for (const r of rows) for (const a of r.aliases) if (wanted.has(a) && !out.has(a)) out.set(a, r);
  for (const r of rows) if (wanted.has(r.slug)) out.set(r.slug, r);
  return out;
}

/** Resolves written link targets (`Title`, `Folder/Title#section`) against the org's pages. */
export async function resolveWikiTargets(db: Executor, orgId: string, refs: WikiLinkRef[]) {
  const pages = await pagesBySlug(
    db,
    orgId,
    refs.map((r) => r.slug),
  );
  return refs.map((r) => resolved(r, pages));
}

function resolved(
  r: WikiLinkRef,
  pages: Map<string, { slug: string; title: string; restricted: boolean }>,
): ResolvedWikiLink {
  const page = pages.get(r.slug);
  const visible = page?.restricted ? undefined : page;
  return {
    target: r.target,
    label: r.label,
    section: r.section,
    slug: visible?.slug ?? r.slug,
    title: visible?.title ?? null,
    exists: Boolean(page),
    ...(page?.restricted ? { restricted: true as const } : {}),
  };
}

export const linkSlugs = (text: string) => [...new Set(parseWikiLinks(text).map((r) => r.slug))];

type WikiLinkSource = { type: "page" | "message" | "issue"; id: string; channelId?: string | null };

export function wikiLinkRows(
  orgId: string,
  from: WikiLinkSource,
  slugs: string[],
  pages: ReadonlyMap<string, { id: string }>,
) {
  return slugs.map((toSlug) => ({
    orgId,
    fromType: from.type,
    fromId: from.id,
    fromPageId: from.type === "page" ? from.id : null,
    channelId: from.channelId ?? null,
    toSlug,
    toPageId: pages.get(toSlug)?.id ?? null,
  }));
}

export async function insertWikiLinks(db: Executor, links: (typeof wikiLinks.$inferInsert)[]) {
  // At most 100 distinct targets per note, up to 500 notes in a vault batch.
  for (let i = 0; i < links.length; i += 2000)
    await db
      .insert(wikiLinks)
      .values(links.slice(i, i + 2000))
      .onConflictDoNothing();
}

/**
 * Replaces the links recorded for one source (a page, a message, an issue)
 * with the ones in `text`. Targets that don't exist yet are kept with no
 * page, and resolve when the page is created.
 */
export async function syncWikiLinks(db: Executor, orgId: string, from: WikiLinkSource, text: string) {
  const slugs = linkSlugs(text);
  await db.delete(wikiLinks).where(and(eq(wikiLinks.fromType, from.type), eq(wikiLinks.fromId, from.id)));
  if (slugs.length === 0) return;
  const pages = await pagesBySlug(db, orgId, slugs);
  await insertWikiLinks(db, wikiLinkRows(orgId, from, slugs, pages));
}

/**
 * Adds `meta.wikiLinks` (target, label, slug, title, exists) to messages that
 * contain `[[…]]`, resolved now (a page created later shows as existing).
 * Messages without links cost nothing.
 */
export async function withWikiLinks<T extends { body: string; meta: Record<string, unknown> }>(
  db: Executor,
  orgId: string,
  list: T[],
): Promise<T[]> {
  const parsed = list.map((m) => parseWikiLinks(m.body));
  if (parsed.every((p) => p.length === 0)) return list;
  const pages = await pagesBySlug(
    db,
    orgId,
    parsed.flat().map((r) => r.slug),
  );
  return list.map((m, i) => {
    const refs = parsed[i] ?? [];
    if (refs.length === 0) return m;
    const wikiLinks = refs.map((r) => resolved(r, pages));
    return { ...m, meta: { ...m.meta, wikiLinks } };
  });
}
