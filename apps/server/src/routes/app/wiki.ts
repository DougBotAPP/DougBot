import { connectorOAuthApps } from "@dougbot/config";
import {
  appendSourceToWiki,
  createPageFromSource,
  createWikiPage,
  deleteWikiPage,
  deleteWikiPages,
  diffWikiVersions,
  getWikiFolderAudience,
  getWikiPage,
  getWikiVersion,
  importWikiPages,
  listWikiPages,
  listWikiVersions,
  moveWikiPage,
  parseWikiLinks,
  purgeWikiPages,
  readGithubNotes,
  renameWikiPage,
  requirePermission,
  resolveWikiTargets,
  restoreWikiPage,
  restoreWikiPages,
  setWikiFolderAudience,
  setWikiPageAgentContext,
  setWikiPageAudience,
  setWikiPageLock,
  setWikiPagePinned,
  setWikiPagesAgents,
  suggestWikiPages,
  topWikiReads,
  updateWikiPage,
  WIKI_CONTEXT_MAX,
  WIKI_IMPORT_MAX_NOTES,
  WIKI_IMPORT_SOURCES,
  WIKI_TRASH_DAYS,
  type WikiActor,
  type WikiDeps,
  wikiGraph,
  wikiTree,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { errorResponse } from "../../http/errors";
import { githubAppOf } from "../github-app";
import {
  type AppDeps,
  body,
  described,
  errors,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";
import { AudienceChoice } from "./schemas";

const tags = ["Wiki"];
const Author = z
  .object({
    type: z.enum(["person", "agent"]),
    id: scalar.text,
    onBehalfOf: described.nullableText("Agents: the person who asked for the edit."),
  })
  .openapi("WikiAuthor");
const Audience = z
  .object({
    roleIds: z.array(scalar.uuid).max(100),
    userIds: z.array(z.string().min(1).max(200)).max(500),
  })
  .openapi("WikiAudience");
const AgentIds = z.array(scalar.uuid).max(500);
const FolderAudience = z
  .object({
    folder: scalar.text,
    audience: Audience.nullable().openapi({ description: "null = every member." }),
    agentIds: AgentIds.nullable().openapi({ description: "null = every agent." }),
    editors: Audience.nullable().openapi({ description: "Who edits among those who see it; null = all of them." }),
    agentEditorIds: AgentIds.nullable().openapi({ description: "null = every agent that reads it." }),
  })
  .openapi("WikiFolderAudience");
const Summary = z
  .object({
    id: scalar.uuid,
    slug: described.text('"guia-de-deploy": unique in the org, no folder; changes on rename.'),
    title: scalar.text,
    folder: described.text('"Processos/Vendas" ("" = the root).'),
    tags: z.array(scalar.text),
    version: scalar.number,
    locked: described.boolean("Only admins edit it."),
    pinned: described.boolean("At the top of the wiki for everyone."),
    agentContext: described.boolean(
      "In every run of an agent that reads it, within the wiki's budget (at most 3 per workspace).",
    ),
    audience: Audience.nullable().openapi({
      description: "Limited to these roles and people (plus owners); null = every member.",
    }),
    agentIds: AgentIds.nullable().openapi({ description: "Limited to these agents; null = every agent." }),
    editors: Audience.nullable().openapi({
      description: "The people who edit it, among those who see it and hold `edit_wiki`; null = all of them.",
    }),
    agentEditorIds: AgentIds.nullable().openapi({ description: "Limited to these agents; null = every agent." }),
    audienceFolder: described.nullableText("The folder whose audience it follows."),
    excerpt: described.text("The start of the text, plain."),
    sourceType: described.nullableText('"obsidian" for an imported page.'),
    sourceName: described.nullableText("An imported page: the vault's name."),
    importId: described.nullableText("The import that brought it (null for pages imported before imports had ids)."),
    updatedAt: scalar.text,
    updatedBy: Author,
    deletedAt: described.nullableText("In the trash since then; null for a live page."),
  })
  .openapi("WikiPageSummary");
const Backlink = z
  .union([
    z.object({ kind: z.literal("page"), slug: scalar.text, title: scalar.text, excerpt: scalar.text }),
    z.object({
      kind: z.literal("message"),
      channelId: scalar.uuid,
      messageId: scalar.uuid,
      channelName: scalar.text,
      dm: z
        .object({ type: z.enum(["agent", "person"]), id: scalar.text })
        .nullable()
        .openapi({ description: "In a direct conversation: who it is with (a DM's name is an internal key)." }),
      excerpt: scalar.text,
      at: scalar.text,
    }),
    z.object({ kind: z.literal("issue"), number: scalar.number, title: scalar.text }),
  ])
  .openapi("WikiBacklink");
const AgentReads = z.object({
  total: scalar.number,
  agents: z.array(z.object({ agentId: scalar.text, count: scalar.number })),
});
const Page = Summary.extend({
  body: scalar.text,
  createdAt: scalar.text,
  createdBy: Author,
  authors: z.array(Author).openapi({ description: "Everyone who wrote it, most recent first." }),
  backlinks: z.array(Backlink),
  folderAudience: FolderAudience.nullable().openapi({
    description: "The closest limited folder: this page can only be narrower.",
  }),
  canEdit: described.boolean(
    "The editors' list lets this reader edit it; a locked page or a missing `edit_wiki` still stop them.",
  ),
  links: z.array(
    z.object({ target: scalar.text, slug: scalar.text, title: scalar.nullableText, exists: scalar.boolean }),
  ),
  source: z
    .object({
      type: scalar.text,
      id: scalar.text,
      channelId: scalar.optionalText,
      attachments: z
        .record(scalar.text, scalar.text)
        .optional()
        .openapi({ description: "Imported attachments: file name → Drive artifact id (for `![[file]]`)." }),
    })
    .nullable(),
  reads: AgentReads.extend({
    last: z
      .object({
        agentId: scalar.text,
        channelId: scalar.nullableText,
        channelName: described.nullableText("Only for public channels."),
        at: scalar.text,
      })
      .nullable(),
  }).openapi({ description: "Agents that used the page in the last 7 days (in their context or opened)." }),
}).openapi("WikiPage");
const Version = z
  .object({
    version: scalar.number,
    at: scalar.text,
    author: Author,
    note: scalar.nullableText,
    noteCode: scalar.optionalText,
    noteParams: z.record(scalar.text, scalar.text).optional(),
    title: scalar.text,
  })
  .openapi("WikiVersion");
const Source = z
  .object({ kind: z.literal("message"), channelId: scalar.uuid, messageId: scalar.uuid })
  .openapi("WikiSource");
const Title = z.string().trim().min(1).max(200);
const Folder = z.string().max(200);
const Tags = z.array(z.string().max(40)).max(20);
const PageParams = OrgParams.extend({ slug: z.string().min(1).max(200) });
const conflict = errorResponse("`version_conflict`: someone saved first; `slug_taken`: the name is in use");

/**
 * The org wiki (ADR 0023): pages every member reads and edits (admins can lock
 * one), linked with `[[Title]]`, with history, backlinks and a graph.
 * `{slug}` also accepts the page id.
 */
export function wikiRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const wiki = (): WikiDeps => ({
    db,
    pubsub: adapters.pubsub,
    search: { db, search: adapters.search, gateway: { embed: deps.extras?.embed ?? (async () => null) } },
  });
  const person = (userId: string): WikiActor => ({ type: "person", userId });

  workspace.get(
    "/wiki/pages",
    {
      summary: "Pages without bodies (all, or by folder, tag or title words), most recent first",
      query: z.object({
        folder: z.string().max(200).optional(),
        tag: z.string().max(40).optional(),
        q: z.string().max(200).optional(),
        deleted: z
          .stringbool()
          .optional()
          .openapi({
            description: `The trash: pages deleted in the last ${WIKI_TRASH_DAYS} days, to restore (then they are gone).`,
          }),
      }),
      responses: returns.object({ pages: z.array(Summary) }),
    },
    async (c, { orgId }, userId) =>
      c.json({ pages: await listWikiPages(db, person(userId), orgId, c.req.valid("query")) }, 200),
  );

  workspace.get(
    "/wiki/tree",
    {
      summary: "Folders and tags with counts, all pages and the latest ones (the sidebar)",
      responses: returns.object({
        pages: z.array(Summary),
        folders: z.array(z.object({ path: scalar.text, count: scalar.number })),
        tags: z.array(z.object({ tag: scalar.text, count: scalar.number })),
        recent: z.array(Summary),
      }),
    },
    async (c, { orgId }, userId) => c.json(await wikiTree(db, person(userId), orgId), 200),
  );

  workspace.get(
    "/wiki/search",
    {
      summary: "Title search for the `[[` autocomplete (titles starting with the text first)",
      query: z.object({ q: z.string().max(200).default("") }),
      responses: returns.object({ pages: z.array(Summary) }),
    },
    async (c, { orgId }, userId) => {
      const pages = await suggestWikiPages(db, person(userId), orgId, c.req.valid("query").q);
      return c.json({ pages }, 200);
    },
  );

  workspace.post(
    "/wiki/resolve",
    {
      summary: "Resolve `[[…]]` links (or a text containing them): for issues and documents",
      body: objectBody({
        targets: z.array(z.string().max(300)).max(200).optional(),
        text: z.string().max(200_000).optional(),
      }),
      responses: returns.object({
        links: z.array(
          z.object({
            target: scalar.text,
            label: scalar.text,
            section: scalar.nullableText,
            slug: scalar.text,
            title: scalar.nullableText,
            exists: scalar.boolean,
            restricted: z
              .literal(true)
              .optional()
              .openapi({ description: "Limited to an audience: no title, and only its audience opens it." }),
          }),
        ),
      }),
    },
    async (c, { orgId }, userId) => {
      await requirePermission(db, userId, orgId, "read");
      const input = c.req.valid("json");
      const text = [input.text ?? "", ...(input.targets ?? []).map((t) => `[[${t.replace(/[[\]]/g, "")}]]`)].join("\n");
      return c.json({ links: await resolveWikiTargets(db, orgId, parseWikiLinks(text)) }, 200);
    },
  );

  workspace.get(
    "/wiki/graph",
    {
      summary: "Pages and the links between them (`unresolved`: links to pages not written yet)",
      responses: returns.object({
        nodes: z.array(
          z.object({
            id: scalar.uuid,
            slug: scalar.text,
            title: scalar.text,
            folder: scalar.text,
            tags: z.array(scalar.text),
            agentId: scalar.nullableUuid,
            sourceType: described.nullableText('"obsidian" for an imported page.'),
          }),
        ),
        edges: z.array(z.object({ from: scalar.text, to: scalar.text })),
        unresolved: z.array(z.object({ from: scalar.text, toSlug: scalar.text })),
      }),
    },
    async (c, { orgId }, userId) => c.json(await wikiGraph(db, person(userId), orgId), 200),
  );

  workspace.post(
    "/wiki/pages",
    {
      summary: "Create a page (the slug comes from the title)",
      body: objectBody({
        title: Title,
        body: z.string().max(200_000).default(""),
        folder: Folder.optional(),
        tags: Tags.optional(),
        note: z.string().max(300).optional(),
        audience: AudienceChoice.optional().openapi({
          description: "Who sees it, inside its folder's audience. Left out: its folder's, or everyone.",
        }),
      }),
      responses: { 201: json(Page, "Created"), ...errors, 409: conflict },
    },
    async (c, { orgId }, userId) =>
      c.json(await createWikiPage(wiki(), person(userId), orgId, c.req.valid("json")), 201),
  );

  workspace.post(
    "/wiki/save",
    {
      summary: '"Salvar na wiki" on a new page: a message, with a link back to it',
      body: objectBody({ source: Source, title: Title.optional(), folder: Folder.optional(), tags: Tags.optional() }),
      responses: returns.created(Page),
    },
    async (c, { orgId }, userId) => c.json(await createPageFromSource(wiki(), userId, orgId, c.req.valid("json")), 201),
  );

  workspace.get(
    "/wiki/pages/{slug}",
    {
      summary: "A page with its backlinks (an old slug still finds it)",
      params: PageParams,
      responses: returns.ok(Page),
    },
    async (c, { orgId, slug }, userId) => c.json(await getWikiPage(db, person(userId), orgId, slug), 200),
  );

  workspace.put(
    "/wiki/pages/{slug}",
    {
      summary: "Save an edit (409 `version_conflict` if someone saved after `baseVersion`)",
      params: PageParams,
      body: objectBody({
        body: z.string().max(200_000),
        baseVersion: z.number().int().min(1),
        title: Title.optional(),
        folder: Folder.optional(),
        tags: Tags.optional(),
        note: z.string().max(300).optional(),
      }),
      responses: { 200: json(Page), ...errors, 409: conflict },
    },
    async (c, { orgId, slug }, userId) =>
      c.json(await updateWikiPage(wiki(), person(userId), orgId, slug, c.req.valid("json")), 200),
  );

  workspace.post(
    "/wiki/pages/{slug}/append",
    {
      summary: '"Salvar na wiki" on an existing page: appends the message, with where it came from',
      params: PageParams,
      body: objectBody({
        text: z.string().max(200_000).optional().openapi({ description: "Your own text instead of the source's." }),
        source: Source,
        section: z.string().max(200).optional(),
      }),
      responses: returns.ok(Page),
    },
    async (c, { orgId, slug }, userId) =>
      c.json(await appendSourceToWiki(wiki(), userId, orgId, slug, c.req.valid("json")), 200),
  );

  workspace.post(
    "/wiki/pages/{slug}/rename",
    {
      summary: "New title and slug; links in other pages follow, old links keep working",
      params: PageParams,
      body: objectBody({ title: Title }),
      responses: { 200: json(Page), ...errors, 409: conflict },
    },
    async (c, { orgId, slug }, userId) =>
      c.json(await renameWikiPage(wiki(), person(userId), orgId, slug, c.req.valid("json")), 200),
  );

  workspace.post(
    "/wiki/pages/{slug}/move",
    {
      summary: 'Move to another folder ("" = the root)',
      params: PageParams,
      body: objectBody({ folder: Folder }),
      responses: returns.ok(Page),
    },
    async (c, { orgId, slug }, userId) =>
      c.json(await moveWikiPage(wiki(), person(userId), orgId, slug, c.req.valid("json").folder), 200),
  );

  const Ids = z.array(scalar.uuid).max(5000);
  const Failed = z.array(z.object({ id: scalar.text, title: scalar.text, code: scalar.text }));

  workspace.post(
    "/wiki/bulk/delete",
    {
      summary: "Move many pages to the trash: chosen ones, a folder with its subfolders, or one import",
      description:
        "Give one of `ids`, `folder`, `importId` or `source` (an import made before imports had ids). Pages this person may not delete (locked, or off their editors) stay and are counted in `kept`. `wiki.folder_required`: an empty folder.",
      body: body(
        z.union([
          z.object({ ids: Ids }),
          z.object({ folder: Folder }),
          z.object({ importId: scalar.uuid }),
          z.object({ source: z.object({ type: z.string().max(40), name: z.string().max(200) }) }),
        ]),
      ),
      responses: returns.object({ deleted: scalar.number, kept: scalar.number }),
    },
    async (c, { orgId }, userId) => c.json(await deleteWikiPages(wiki(), userId, orgId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/wiki/trash/restore",
    {
      summary: "Bring pages back from the trash",
      description:
        "A page whose address a live page took since stays in the trash, in `failed` with `wiki.restore_slug_taken`.",
      body: objectBody({ ids: Ids }),
      responses: returns.object({ restored: scalar.number, kept: scalar.number, failed: Failed }),
    },
    async (c, { orgId }, userId) => c.json(await restoreWikiPages(wiki(), userId, orgId, c.req.valid("json").ids), 200),
  );

  workspace.post(
    "/wiki/trash/purge",
    {
      summary: `Delete pages of the trash for good (\`ids\`), or empty it (no \`ids\`), before the ${WIKI_TRASH_DAYS} days`,
      body: objectBody({ ids: Ids.optional() }),
      responses: returns.object({ purged: scalar.number, kept: scalar.number }),
    },
    async (c, { orgId }, userId) => c.json(await purgeWikiPages(wiki(), userId, orgId, c.req.valid("json").ids), 200),
  );

  workspace.put(
    "/wiki/bulk/agents",
    {
      summary: "Choose which agents read many pages at once (`agentIds` null = every agent); who sees them stays",
      description: "For people who edit the wiki and manage roles. Pages that can't change come back in `failed`.",
      body: objectBody({ ids: Ids, agentIds: AgentIds.nullable() }),
      responses: returns.object({ changed: scalar.number, failed: Failed }),
    },
    async (c, { orgId }, userId) => {
      const { ids, agentIds } = c.req.valid("json");
      return c.json(await setWikiPagesAgents(wiki(), userId, orgId, ids, agentIds), 200);
    },
  );

  workspace.post(
    "/wiki/pages/{slug}/context",
    {
      summary: `"Sempre no contexto dos agentes": the page goes into every run of an agent that reads it (at most ${WIKI_CONTEXT_MAX})`,
      description: "`wiki.context_full`: the workspace already has the most pages always in context.",
      params: PageParams,
      body: objectBody({ on: scalar.boolean }),
      responses: returns.ok(Page),
    },
    async (c, { orgId, slug }, userId) =>
      c.json(await setWikiPageAgentContext(wiki(), userId, orgId, slug, c.req.valid("json").on), 200),
  );

  workspace.post(
    "/wiki/pages/{slug}/pin",
    {
      summary: "Pin a page to the top of the wiki (or unpin it)",
      params: PageParams,
      body: objectBody({ pinned: scalar.boolean }),
      responses: returns.ok(Page),
    },
    async (c, { orgId, slug }, userId) =>
      c.json(await setWikiPagePinned(wiki(), userId, orgId, slug, c.req.valid("json").pinned), 200),
  );

  workspace.get(
    "/wiki/reads",
    {
      summary: "What the agents opened most in the last 7 days (pages that only went into a run's context don't count)",
      responses: returns.ok(
        z.array(AgentReads.extend({ slug: scalar.text, title: scalar.text })).openapi("WikiTopReads"),
      ),
    },
    async (c, { orgId }, userId) => c.json(await topWikiReads(db, person(userId), orgId), 200),
  );

  // The Markdown notes behind a GitHub link (a repository, a folder or one file) and the files they may embed, as a
  // zip the app reviews like a folder before importing: nothing is saved. A private repository is read with the
  // workspace's GitHub (the GitHub App's token for it, else the connection's), for who edits any agent. Tokens stay
  // here. `github.repo_missing` when none reads it, `wiki.github_no_notes`, `wiki.github_too_large`.
  const github = {
    connectors: {
      db,
      keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
      oauthApps: connectorOAuthApps(deps.config),
      publicUrl: deps.config.PUBLIC_URL,
      http: deps.extras?.http,
    },
    get app() {
      return githubAppOf(deps);
    },
  };
  app.get("/organizations/:orgId/wiki/import/github", async (c) => {
    const notes = await readGithubNotes(
      { db, fetch: deps.extras?.http, resolveHost: deps.extras?.resolveHost, github },
      c.get("user").id,
      c.req.param("orgId"),
      c.req.query("url") ?? "",
    );
    return new Response(notes, {
      headers: {
        "content-type": "application/zip",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  });

  workspace.post(
    "/wiki/import",
    {
      summary: "Import notes (an Obsidian vault, a GitHub link or Markdown files, read by the app) as pages",
      description: `Up to ${WIKI_IMPORT_MAX_NOTES} notes per call; the app sends a big vault in batches with one \`importId\`. Attachments go to the Drive first (upload), and each note says which ones it embeds. A note that can't be a page comes back in \`failed\` and the others still go in; tags, aliases and attachment names past their limits are cut.`,
      body: objectBody({
        source: z.object({ type: z.enum(WIKI_IMPORT_SOURCES), name: z.string().max(200) }),
        notes: z
          .array(
            z.object({
              title: z.string().max(1000),
              folder: z.string().max(1000).optional(),
              body: z.string().max(1_000_000),
              tags: z.array(z.string().max(1000)).max(200).optional(),
              aliases: z.array(z.string().max(1000)).max(200).optional(),
              attachments: z.record(z.string().max(1000), scalar.uuid).optional(),
            }),
          )
          .max(WIKI_IMPORT_MAX_NOTES),
        folder: Folder.optional().openapi({ description: "Put everything under this folder." }),
        onConflict: z.enum(["keep_both", "skip"]).default("keep_both"),
        importId: described.optionalUuid(
          "The same for every batch and retry of one import: its pages keep it (delete it as one).",
        ),
      }),
      responses: returns.ok(
        z
          .object({
            created: z.array(Summary),
            skipped: z.array(scalar.text).openapi({ description: "Titles left out (a page already had the name)." }),
            failed: z.array(z.object({ title: scalar.text, reason: z.enum(["title", "too_long"]) })),
          })
          .openapi("WikiImportResult"),
        "Imported",
      ),
    },
    async (c, { orgId }, userId) => c.json(await importWikiPages(wiki(), userId, orgId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/wiki/pages/{slug}/lock",
    {
      summary: "Lock (only admins edit) or unlock a page; admins only",
      params: PageParams,
      body: objectBody({ locked: scalar.boolean }),
      responses: returns.ok(Page),
    },
    async (c, { orgId, slug }, userId) =>
      c.json(await setWikiPageLock(wiki(), userId, orgId, slug, c.req.valid("json").locked), 200),
  );

  workspace.put(
    "/wiki/pages/{slug}/audience",
    {
      summary:
        "Limit a page to roles and people (owners always read it) and to some agents, or open it with `null`; for people who edit the wiki and manage roles",
      description:
        "Anyone who edits the page, for `audience` alone. `wiki.audience_forbidden`: `agentIds` or `editors` without `edit_wiki` and `manage_roles`; `wiki.audience_excludes_you`: the audience must include you; `wiki.audience_wider_than_folder`: inside a limited folder a page can only be narrower; `wiki.editors_exclude_you`: the editors must include you. People outside it get `wiki.no_access` on the page, and those off its editors `wiki.edit_limited` on a write. Leaving out `agentIds`, or `editors` with `agentEditorIds`, keeps the page's own.",
      params: PageParams,
      body: objectBody({
        audience: Audience.nullable(),
        agentIds: AgentIds.nullable().optional(),
        editors: Audience.nullable().optional(),
        agentEditorIds: AgentIds.nullable().optional(),
      }),
      responses: returns.ok(Page),
    },
    async (c, { orgId, slug }, userId) => {
      const { audience, agentIds, editors, agentEditorIds } = c.req.valid("json");
      const edit =
        editors === undefined && agentEditorIds === undefined
          ? undefined
          : { editors: editors ?? null, agentEditorIds: agentEditorIds ?? null };
      return c.json(await setWikiPageAudience(wiki(), userId, orgId, slug, audience, agentIds, edit), 200);
    },
  );

  workspace.get(
    "/wiki/folder-audience",
    {
      summary: "A folder's audience and the closest limited folder above it (\"\" = the wiki's root)",
      query: z.object({ folder: z.string().max(200) }),
      responses: returns.object({ own: FolderAudience.nullable(), above: FolderAudience.nullable() }),
    },
    async (c, { orgId }, userId) =>
      c.json(await getWikiFolderAudience(db, userId, orgId, c.req.valid("query").folder), 200),
  );

  workspace.put(
    "/wiki/folder-audience",
    {
      summary:
        "Limit a folder to roles, people and agents (both `null` opens it); for people who edit the wiki and manage roles",
      description:
        "Reaches the pages in it and its subfolders, and a page created or moved in takes it. A page with its own narrower audience keeps it, cut to fit. `folder` \"\" is the wiki's root: every page. Same errors as a page's audience.",
      body: objectBody({
        folder: z.string().max(200),
        audience: Audience.nullable(),
        agentIds: AgentIds.nullable(),
        editors: Audience.nullable().optional(),
        agentEditorIds: AgentIds.nullable().optional(),
      }),
      responses: returns.object({ folder: scalar.text, pages: scalar.number }),
    },
    async (c, params, userId) => {
      const { folder, audience, agentIds, editors, agentEditorIds } = c.req.valid("json");
      const edit = { editors: editors ?? null, agentEditorIds: agentEditorIds ?? null };
      const { orgId } = params;
      return c.json(await setWikiFolderAudience(wiki(), userId, orgId, folder, audience, agentIds, edit), 200);
    },
  );

  workspace.delete(
    "/wiki/pages/{slug}",
    {
      summary: "Move a page to the trash (restore brings it back)",
      params: PageParams,
      responses: returns.done,
    },
    async (c, { orgId, slug }, userId) => {
      await deleteWikiPage(wiki(), person(userId), orgId, slug);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/wiki/pages/{slug}/restore",
    {
      summary: "Bring a deleted page back (by id, or the latest deleted page with that slug)",
      params: PageParams,
      responses: { 200: json(Page), ...errors, 409: conflict },
    },
    async (c, { orgId, slug }, userId) => c.json(await restoreWikiPage(wiki(), person(userId), orgId, slug), 200),
  );

  workspace.get(
    "/wiki/pages/{slug}/history",
    {
      summary: "Every version, newest first, with author (and for whom, for agents) and note",
      params: PageParams,
      responses: returns.object({ versions: z.array(Version) }),
    },
    async (c, { orgId, slug }, userId) =>
      c.json({ versions: await listWikiVersions(db, person(userId), orgId, slug) }, 200),
  );

  workspace.get(
    "/wiki/pages/{slug}/versions/{version}",
    {
      summary: "One version's content",
      params: PageParams.extend({ version: z.coerce.number().int().min(1) }),
      responses: returns.object({
        version: scalar.number,
        title: scalar.text,
        body: scalar.text,
        folder: scalar.text,
        tags: z.array(scalar.text),
        at: scalar.text,
        author: Author,
        note: scalar.nullableText,
      }),
    },
    async (c, { orgId, slug, version }, userId) =>
      c.json(await getWikiVersion(db, person(userId), orgId, slug, version), 200),
  );

  workspace.get(
    "/wiki/pages/{slug}/diff",
    {
      summary: "What changed between two versions (lines and a unified patch)",
      params: PageParams,
      query: z.object({ from: z.coerce.number().int().min(1), to: z.coerce.number().int().min(1) }),
      responses: returns.object({
        from: scalar.number,
        to: scalar.number,
        titleChanged: z.object({ from: scalar.text, to: scalar.text }).nullable(),
        added: scalar.number,
        removed: scalar.number,
        lines: z.array(z.object({ type: z.enum(["same", "add", "del"]), text: scalar.text })),
        patch: scalar.text,
      }),
    },
    async (c, { orgId, slug }, userId) => {
      const { from, to } = c.req.valid("query");
      return c.json(await diffWikiVersions(db, person(userId), orgId, slug, from, to), 200);
    },
  );

  return app;
}
