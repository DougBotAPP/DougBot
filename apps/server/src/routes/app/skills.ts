import { connectorOAuthApps } from "@dougbot/config";
import {
  agentMadeSkills,
  agentSkillList,
  approveSkillUpdate,
  COMPUTER_SKILLS_PICK_MAX,
  computerSkills,
  deleteSkill,
  dismissSkillUpdate,
  draftRunSkill,
  draftTaughtSkill,
  getSkill,
  getSkillFile,
  getSkillSettings,
  importComputerSkills,
  importPickedSkills,
  importSkillFile,
  importSkillFromUrl,
  importSkillZip,
  listSkills,
  parseSkillMarkdown,
  reopenSkillUpdate,
  restoreSkill,
  revertSkillChange,
  SKILL_LIMITS,
  type SkillDeps,
  saveRunSkill,
  saveSkill,
  saveTaughtSkill,
  setAgentSkills,
  setSkillAgentsImprove,
  setSkillAutoUpdate,
  setSkillLocked,
  setSkillSettings,
  skillUsage,
  undoSkillUpdate,
  updateSkill,
  updateSkillFromSource,
  ValidationError,
} from "@dougbot/engine";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { SKILL_ZIP_BASE64_CHARS, TEACH_FRAMES } from "@dougbot/tokens/skills";
import { z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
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
import { MarketplaceOrigin } from "./schemas";

const tags = ["Skills"];
const Skill = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    description: scalar.text,
    version: scalar.number,
    source: described.text("`upload`, `url` or `manual`."),
    sourceUrl: scalar.nullableText,
    sourceVia: z.enum(["github_app", "github"]).nullable().openapi({
      description:
        "Which of the workspace's GitHub connections read its private repository (the GitHub App, or the GitHub connector): updating reads through it first, then through the other, and keeps the one that read it. Null: read with no credentials.",
    }),
    defaultForNewAgents: scalar.boolean,
    metadata: z.record(scalar.text, z.unknown()),
    origin: z.enum(["person", "agent"]).openapi({ description: "`agent`: promoted from an agent's how-tos." }),
    ownerAgentId: described.nullableUuid("An agent-made skill's agent (the only one that changes it)."),
    ownerUserId: described.nullableText(
      "A personal skill's person: only they read and change it, and agents use it only on runs that person is behind. Null: the team's.",
    ),
    locked: described.boolean("Agents can't change it; never archived for disuse."),
    house: described.boolean(
      "A Doug team house skill: its text stays on the server, and `body` holds only the workspace's own additions (docs/adr/doug-0063-protected-house-material.md).",
    ),
    useCount: scalar.number,
    lastUsedAt: scalar.nullableText,
    autoUpdate: described.boolean("Read from its link every day and updated from it."),
    checkedAt: described.nullableText("When its link was last read to update it."),
    pendingUpdate: z
      .object({
        scripts: z.array(scalar.text),
        at: scalar.text,
        dismissed: scalar.boolean,
        dismissedAt: described.nullableText("When a person kept the skill as it is."),
        edited: scalar.boolean,
      })
      .nullable()
      .openapi({
        description:
          "An update from its link waiting for who manages skills: it adds or changes files that run (`scripts`), or it would replace what agents changed since (`edited`); `dismissed`: kept out (`…/update/reopen` makes it wait again).",
      }),
    updateError: described.nullableText("Why its last update from its link failed: a stable code the app translates."),
    lastUpdate: z
      .object({
        fromVersion: scalar.number,
        at: scalar.text,
        agentId: described.nullableUuid("The agent that changed it; null: its link."),
        waited: described.boolean("A person chose this update while it waited: undoing it makes it wait again."),
      })
      .nullable()
      .openapi({
        description: "Its last update from its link, or an agent's last change to it, while it can be undone.",
      }),
    agentsImprove: described.nullableBoolean(
      "Agents change it at once when they fix it (a new version, with undo) instead of proposing; files that run always wait. Null: the workspace's setting.",
    ),
    marketplace: MarketplaceOrigin.nullable().optional().openapi({
      description: "Marketplace origin and safe 3-way sync status (null when authored locally or hidden).",
    }),
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("Skill");
const SkillDetail = Skill.extend({
  body: scalar.text,
  files: z.array(
    z.object({
      path: scalar.text,
      size: scalar.number,
      mime: scalar.text,
      status: z.enum(["stored", "script", "ignored"]).openapi({
        description:
          "`stored`: kept, agents can read it (text, an image they see, other files on their computer); `script`: runs only on the agent's computer, never shown; `ignored`: listed only (past the 20 MB a skill keeps for files that aren't text, or installed before such files were kept).",
      }),
    }),
  ),
  pending: z
    .object({
      body: scalar.text,
      description: scalar.text,
      base: z
        .object({ body: scalar.text, description: scalar.text, at: scalar.text })
        .nullable()
        .openapi({ description: "What its link last wrote before agents changed it; null: not known." }),
      files: z.array(
        z.object({
          path: scalar.text,
          before: described.nullableText("Null: a new file, or `large`."),
          after: scalar.nullableText,
          large: described.boolean("Past what the page shows: only its name."),
        }),
      ),
    })
    .nullable()
    .openapi({ description: "The waiting update's content: its text and its files that run, as its link has them." }),
  changes: z
    .array(
      z.object({
        id: scalar.uuid,
        agentId: scalar.uuid,
        at: scalar.text,
        before: scalar.text,
        after: scalar.text,
        undone: scalar.boolean,
      }),
    )
    .openapi({ description: "The agents' changes to its text, newest first (the last 20)." }),
}).openapi("SkillDetail");
const SkillChoice = z
  .object({
    path: described.text("The skill's folder from the repository's root: what `paths` sends."),
    name: scalar.text,
    description: scalar.text,
    replaces: z.enum(["installed", "removed"]).optional().openapi({
      description:
        "A skill of this name is installed (this becomes a new version of it, for every agent that has it) or was removed (it comes back on for none of its old agents).",
    }),
  })
  .openapi("SkillChoice");
const SkillSkipped = z
  .object({
    path: scalar.text,
    code: described.text("Why it can't be installed: stable, the app translates it."),
    message: described.text("English fallback."),
    params: z.record(scalar.text, z.unknown()).optional(),
  })
  .openapi("SkillSkipped");
const ComputerSkill = z
  .object({
    folder: described.text("The skill's folder from the computer's home: what `folders` sends."),
    cli: z.enum(["claude", "codex", "agents"]).openapi({ description: "Whose folder it is in." }),
    name: scalar.text,
    description: scalar.text,
    replaces: z.enum(["installed", "removed"]).optional(),
    problem: z
      .object({ code: scalar.text, message: scalar.text, params: z.record(scalar.text, z.unknown()).optional() })
      .optional()
      .openapi({ description: "Why it can't be installed: a stable code the app translates, and English text." }),
  })
  .openapi("ComputerSkill");
const SkillComputer = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    os: scalar.text,
    state: z.enum(["ready", "offline", "outdated", "system"]).openapi({
      description:
        "`ready`: listed now; `offline`; `outdated`: its app is too old to bring skills; `system`: system mode, no person's skills there.",
    }),
    skills: z.array(ComputerSkill),
    truncated: scalar.optionalBoolean,
  })
  .openapi("SkillComputer");
const SkillParams = OrgParams.extend({ skillId: scalar.uuid });
const SkillListItem = Skill.extend({
  agentsCount: described.number("Active agents with this skill turned on."),
}).openapi("SkillListItem");

const Personal = described.optionalBoolean(
  "The person's own skill, which any member adds, instead of the team's (who manages agents).",
);

/** Reading a link downloads the repository's archive (up to 50 MB): to list its skills, install or update one. */
const LINK_READS = { limit: 60, windowMs: 3600_000 };

/**
 * Skills in Markdown (`SKILL.md`, ADR 0020): install by zip, GitHub URL or by
 * hand (the team's by who manages agents, a personal one by any member), and turn them on per agent. No code runs:
 * scripts are listed as ignored.
 */
export function skillRoutes(deps: AppDeps) {
  const { db } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  // Private repositories are read with the workspace's GitHub: the GitHub App's token for the repository, else the
  // GitHub connection's. Tokens stay here.
  const github = {
    connectors: {
      db,
      keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
      oauthApps: connectorOAuthApps(deps.config),
      publicUrl: deps.config.PUBLIC_URL,
      http: deps.extras?.http,
    },
    get app() {
      return githubAppOf(deps);
    },
  };
  const skills = (): SkillDeps => {
    const blobs = deps.extras?.artifacts?.blobs;
    if (!blobs) throw new Error("storage is not configured on this server");
    return {
      db,
      blobs,
      fetch: deps.extras?.http,
      resolveHost: deps.extras?.resolveHost,
      github,
      pubsub: deps.adapters.pubsub,
    };
  };
  const linkReadAllowed = async (userId: string) =>
    (await deps.adapters.rateLimiter.consume(`skill-link:${userId}`, LINK_READS)).allowed;
  const tooManyReads = "Too many skill links read. Try again later.";

  workspace.get(
    "/skills",
    {
      summary: "The organization's skills",
      description:
        "The team's skills and the person's own personal ones. For who manages agents, also everyone else's personal skills, with only their name, person and agents.",
      responses: returns.object({ skills: z.array(SkillListItem) }),
    },
    async (c, { orgId }, userId) => c.json({ skills: await listSkills(db, userId, orgId, { others: true }) }, 200),
  );

  const SkillSettings = z
    .object({
      agentsImprove: described.boolean(
        "Agentes melhoram as skills sozinhos: an agent's fix to a skill a person made applies at once (a new version, with undo, its author told) instead of waiting as a proposal. Files that run always wait for a person, and so does a fix after the agent read outside content.",
      ),
    })
    .openapi("SkillSettings");
  workspace.get(
    "/skill-usage",
    {
      summary: "Active agents using team skills or your personal skills",
      responses: returns.object({ usage: z.array(z.object({ agentId: z.string(), skillIds: z.array(z.string()) })) }),
    },
    async (c, { orgId }, userId) => c.json({ usage: await skillUsage(db, userId, orgId) }, 200),
  );
  workspace.get(
    "/skill-settings",
    {
      summary: "The workspace's skill settings",
      responses: returns.ok(SkillSettings),
    },
    async (c, { orgId }, userId) => c.json(await getSkillSettings(db, userId, orgId), 200),
  );
  workspace.put(
    "/skill-settings",
    {
      summary: "Change the workspace's skill settings (who manages agents)",
      body: body(SkillSettings),
      responses: returns.ok(SkillSettings),
    },
    async (c, { orgId }, userId) => c.json(await setSkillSettings(db, userId, orgId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/skills",
    {
      summary: "Create a skill by hand: a SKILL.md text, or name + description + body",
      body: body(
        z.union([
          z.object({
            markdown: z.string().max(250_000),
            defaultForNewAgents: scalar.optionalBoolean,
            personal: Personal,
          }),
          z.object({
            name: z.string().max(64),
            description: z.string().max(1024),
            body: z.string().max(200_000),
            defaultForNewAgents: scalar.optionalBoolean,
            personal: Personal,
          }),
        ]),
      ),
      responses: returns.created(SkillDetail),
    },
    async (c, { orgId }, userId) => {
      const input = c.req.valid("json");
      const parsed =
        "markdown" in input
          ? parseSkillMarkdown(input.markdown)
          : { name: input.name.trim(), description: input.description.trim(), body: input.body, metadata: {} };
      const saved = await saveSkill(skills(), userId, orgId, {
        ...parsed,
        source: "manual",
        defaultForNewAgents: input.defaultForNewAgents,
        owner: input.personal ? userId : null,
      });
      return c.json(saved, 201);
    },
  );

  const TeachingText = z.object({
    name: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(1024),
    body: z.string().trim().min(1).max(20_000),
  });
  workspace.post(
    "/skills/teach/draft",
    {
      summary: "Preview a skill from screenshots selected for AI analysis, without saving them",
      body: body(
        z.strictObject({
          consent: z.literal(true),
          language: z.enum(LOCALE_CODES),
          frames: z.array(z.string().max(TEACH_FRAMES.base64Chars).base64()).min(1).max(TEACH_FRAMES.count),
        }),
      ),
      responses: {
        200: json(TeachingText.extend({ canEnable: scalar.boolean })),
        429: errorResponse("Too many demonstrations"),
        ...errors,
      },
    },
    async (c, { orgId }, actor) => {
      const context = deps.extras?.context;
      if (!context) throw new ValidationError("AI unavailable", "skill.teach_vision");
      const rate = await deps.adapters.rateLimiter.consume(`teach-skill:${actor}`, { limit: 12, windowMs: 3600_000 });
      if (!rate.allowed) return apiError(c, 429, "rate_limited", "Too many demonstrations");
      c.header("Cache-Control", "no-store");
      return c.json(await draftTaughtSkill(context, actor, orgId, c.req.valid("json"), c.req.raw.signal), 200);
    },
  );
  workspace.post(
    "/skills/teach",
    {
      summary: "Save the personally reviewed text of a new personal skill",
      body: body(TeachingText.extend({ reviewed: z.literal(true), enable: scalar.boolean }).strict()),
      responses: returns.created(SkillDetail),
    },
    async (c, { orgId }, userId) => c.json(await saveTaughtSkill(skills(), userId, orgId, c.req.valid("json")), 201),
  );

  // Skills from the person's own computer (docs/adr/doug-0153-skills-from-the-computer.md).
  const computerDeps = () => {
    const hub = deps.extras?.sandbox?.machines?.hub;
    if (!hub) throw new ValidationError("Connected computers are not available on this server");
    return { ...skills(), hub };
  };
  workspace.get(
    "/computer-skills",
    {
      summary: "The skills the person's own computers already have, for Claude Code and Codex, read now",
      description:
        "Only the computers this person connected, the workspace's own left out. Each one that is on and new enough lists the skill folders its CLIs read; `personal` compares their names with the person's personal skills instead of the team's.",
      query: z.object({ personal: z.enum(["true", "false"]).optional() }),
      responses: {
        200: json(z.object({ computers: z.array(SkillComputer) })),
        429: errorResponse("Too many looks"),
        ...errors,
      },
    },
    async (c, { orgId }, actor) => {
      if (!(await linkReadAllowed(actor))) return apiError(c, 429, "rate_limited", tooManyReads);
      const personal = c.req.valid("query").personal === "true";
      return c.json(await computerSkills(computerDeps(), actor, orgId, { personal }), 200);
    },
  );
  workspace.post(
    "/computer-skills",
    {
      summary: "Install skills from one of the person's own computers",
      description:
        "Only from a computer this person connected, while it is on. Every folder is read and checked before any skill is saved. 409 `machine.offline`.",
      body: objectBody({
        machineId: scalar.uuid,
        folders: z.array(z.string().max(300)).min(1).max(COMPUTER_SKILLS_PICK_MAX),
        personal: Personal,
      }),
      responses: {
        201: json(z.object({ skills: z.array(SkillDetail) }), "Installed"),
        429: errorResponse("Too many looks"),
        ...errors,
      },
    },
    async (c, { orgId }, userId) => {
      const { machineId, folders, personal } = c.req.valid("json");
      const actor = userId;
      if (!(await linkReadAllowed(actor))) return apiError(c, 429, "rate_limited", tooManyReads);
      const installed = await importComputerSkills(computerDeps(), actor, orgId, machineId, folders, { personal });
      return c.json({ skills: installed }, 201);
    },
  );

  workspace.post(
    "/skills/import",
    {
      summary:
        "Import a skill: a GitHub link (a skill's folder or a file in it, or a folder holding several to pick from) or a zip of the folder (base64)",
      description:
        "A private repository (github.com answers 404) is read through the workspace's GitHub: the GitHub App's token for it, else the GitHub connection's, never sent to the app. `github.repo_missing` says in `connection` how the GitHub connection fared (`none`; `refused`: GitHub no longer takes its token; `ok`: it works and can't see the repository) and in `app` whether the GitHub App is installed on some account for the workspace. `github.unreachable`: GitHub didn't answer, try again.",
      body: body(
        z.union([
          z.object({
            url: z.string().url().max(500),
            paths: z
              .array(z.string().max(500))
              .min(1)
              .max(100)
              .optional()
              .openapi({ description: "The skills picked among the link's `choices` (their `path`)." }),
            list: described.optionalBoolean(
              "Answer with the skills the link holds to pick, even one, installing none.",
            ),
            forAgentId: described.optionalUuid(
              "The agent whose card (`offer_install_skill`) opened the install: what installs goes on for it when the installer may change its skills, else the install stands alone.",
            ),
            personal: Personal,
          }),
          z.object({
            zipBase64: z
              .string()
              .max(SKILL_ZIP_BASE64_CHARS)
              .openapi({
                description: `The skill folder as a zip, base64 (≤ ${SKILL_LIMITS.maxBytes / 1024 / 1024} MB of text and scripts and ${SKILL_LIMITS.assetBytes / 1024 / 1024} MB of other files unzipped).`,
              }),
            personal: Personal,
          }),
          z.object({
            artifactId: described.uuid(
              "A file attached in a conversation (`offer_install_skill` with a file): a .zip of the skill's folder or its SKILL.md, read as the installer may read it.",
            ),
            forAgentId: described.optionalUuid(
              "The agent whose card offered the file: what installs goes on for it, as with `url`.",
            ),
            personal: Personal,
          }),
        ]),
      ),
      responses: {
        200: json(
          z.object({
            choices: z.array(SkillChoice),
            skipped: z.array(SkillSkipped).optional(),
            via: z.enum(["github_app", "github"]).optional(),
          }),
          "The link holds several skills (or `list`): nothing installed, send the ones picked in `paths`. `skipped`: those that can't be installed, with why. `via`: which of the workspace's GitHub connections read it",
        ),
        201: json(
          z.union([SkillDetail, z.object({ skills: z.array(SkillDetail) })]),
          "Created: the skill, or `{ skills }` for `paths`",
        ),
        429: errorResponse("Too many links read, or GitHub limiting this server"),
        ...errors,
      },
    },
    async (c, { orgId }, userId) => {
      const input = c.req.valid("json");
      const actor = userId;
      if ("url" in input) {
        if (!(await linkReadAllowed(actor))) return apiError(c, 429, "rate_limited", tooManyReads);
        const { forAgentId, personal } = input;
        if (input.paths) {
          const installed = await importPickedSkills(skills(), actor, orgId, input.url, input.paths, {
            forAgentId,
            personal,
          });
          return c.json({ skills: installed }, 201);
        }
        const result = await importSkillFromUrl(skills(), actor, orgId, input.url, {
          list: input.list,
          forAgentId,
          personal,
        });
        return "choices" in result ? c.json(result, 200) : c.json(result, 201);
      }
      if ("artifactId" in input) {
        const { forAgentId, personal } = input;
        return c.json(await importSkillFile(skills(), actor, orgId, input.artifactId, { forAgentId, personal }), 201);
      }
      let zip: Uint8Array;
      try {
        zip = new Uint8Array(Buffer.from(input.zipBase64, "base64"));
      } catch {
        throw new ValidationError("zipBase64 is not valid base64");
      }
      return c.json(await importSkillZip(skills(), actor, orgId, zip, { personal: input.personal }), 201);
    },
  );

  workspace.get(
    "/skills/{skillId}",
    {
      summary: "A skill with its body and files",
      params: SkillParams,
      responses: returns.ok(SkillDetail),
    },
    async (c, { orgId, skillId }, userId) => c.json(await getSkill(db, userId, orgId, skillId), 200),
  );

  workspace.get(
    "/skills/{skillId}/files/{path}",
    {
      summary: "A stored text file of the skill (scripts and binaries are ignored: 404)",
      params: SkillParams.extend({
        path: z
          .string()
          .min(1)
          .max(300)
          .openapi({ description: "The file's path inside the skill, URL-encoded (`templates%2Frelatorio.md`)." }),
      }),
      query: z.object({
        version: z.coerce.number().int().min(1).optional().openapi({ description: "Default: the current one." }),
      }),
      responses: returns.object({ path: scalar.text, version: scalar.number, mime: scalar.text, content: scalar.text }),
    },
    async (c, { orgId, skillId, path }, userId) => {
      const { version } = c.req.valid("query");
      return c.json(await getSkillFile(skills(), userId, orgId, skillId, path, version), 200);
    },
  );

  workspace.patch(
    "/skills/{skillId}",
    {
      summary: "Edit a skill (a new version), or toggle 'default for new agents'",
      params: SkillParams,
      body: objectBody({
        description: z.string().max(1024).optional(),
        body: z.string().max(200_000).optional(),
        defaultForNewAgents: scalar.optionalBoolean,
        locked: described.optionalBoolean("Freeze it: agents can't change it."),
        autoUpdate: described.optionalBoolean(
          "Update it from its link every day, with the rights of whoever turns it on.",
        ),
        agentsImprove: z
          .boolean()
          .nullable()
          .optional()
          .openapi({ description: "Agents improve it by themselves (null: as the workspace says)." }),
      }),
      responses: returns.ok(SkillDetail),
    },
    async (c, { orgId, skillId }, userId) => {
      const { locked, autoUpdate, agentsImprove, ...rest } = c.req.valid("json");
      const actor = userId;
      let detail: Awaited<ReturnType<typeof getSkill>> | undefined;
      if (locked !== undefined) detail = await setSkillLocked(db, actor, orgId, skillId, locked);
      if (autoUpdate !== undefined) detail = await setSkillAutoUpdate(db, actor, orgId, skillId, autoUpdate);
      if (agentsImprove !== undefined) detail = await setSkillAgentsImprove(db, actor, orgId, skillId, agentsImprove);
      if (detail && Object.values(rest).every((v) => v === undefined)) return c.json(detail, 200);
      return c.json(await updateSkill(skills(), actor, orgId, skillId, rest), 200);
    },
  );

  workspace.post(
    "/skills/{skillId}/restore",
    {
      summary: "Bring back a skill archived for disuse (or deleted), with its agents' assignments",
      params: SkillParams,
      responses: returns.ok(SkillDetail),
    },
    async (c, { orgId, skillId }, userId) => c.json(await restoreSkill(db, userId, orgId, skillId), 200),
  );

  workspace.post(
    "/skills/{skillId}/revert",
    {
      summary: "Undo an agent's last change to its own skill (who edits that agent, or who manages the team's skills)",
      params: SkillParams,
      responses: returns.ok(SkillDetail),
    },
    async (c, { orgId, skillId }, actor) => {
      await revertSkillChange(db, actor, orgId, skillId);
      return c.json(await getSkill(db, actor, orgId, skillId), 200);
    },
  );

  workspace.post(
    "/skills/{skillId}/reimport",
    {
      summary: "Import again from its URL (a new version); files that run wait for approval, as `…/update`",
      params: SkillParams,
      responses: {
        200: json(SkillDetail),
        429: errorResponse("Too many links read, or GitHub limiting this server"),
        ...errors,
      },
    },
    async (c, { orgId, skillId }, actor) => {
      if (!(await linkReadAllowed(actor))) return apiError(c, 429, "rate_limited", tooManyReads);
      // Apps released before `…/update` still call this: the same gate on files that run.
      return c.json((await updateSkillFromSource(skills(), actor, orgId, skillId)).skill, 200);
    },
  );

  const SourceUpdate = z
    .object({
      status: z.enum(["unchanged", "updated", "waiting"]).openapi({
        description:
          "`waiting`: it adds or changes files that run, so it waits for `…/update/approve` (or `…/update/dismiss`).",
      }),
      skill: SkillDetail,
      scripts: z.array(scalar.text).optional().openapi({ description: "`waiting`: the files that run it changes." }),
    })
    .openapi("SkillSourceUpdate");
  const sourceUpdate = (r: Awaited<ReturnType<typeof updateSkillFromSource>>) => ({
    status: r.status,
    skill: r.skill,
    ...(r.status === "waiting" ? { scripts: r.scripts } : {}),
  });

  workspace.post(
    "/skills/{skillId}/update",
    {
      summary: "Update it from its link: new text applies (undoable); files that run wait for approval",
      params: SkillParams,
      responses: {
        200: json(SourceUpdate),
        429: errorResponse("Too many links read, or GitHub limiting this server"),
        ...errors,
      },
    },
    async (c, { orgId, skillId }, actor) => {
      if (!(await linkReadAllowed(actor))) return apiError(c, 429, "rate_limited", tooManyReads);
      return c.json(sourceUpdate(await updateSkillFromSource(skills(), actor, orgId, skillId)), 200);
    },
  );

  workspace.post(
    "/skills/{skillId}/update/approve",
    {
      summary: "Apply the waiting update as it was shown (if its link changed since, it waits again)",
      params: SkillParams,
      responses: {
        200: json(SourceUpdate),
        429: errorResponse("Too many links read, or GitHub limiting this server"),
        ...errors,
      },
    },
    async (c, { orgId, skillId }, actor) => {
      if (!(await linkReadAllowed(actor))) return apiError(c, 429, "rate_limited", tooManyReads);
      return c.json(sourceUpdate(await approveSkillUpdate(skills(), actor, orgId, skillId)), 200);
    },
  );

  workspace.post(
    "/skills/{skillId}/update/dismiss",
    {
      summary: "Refuse the waiting update (the same content isn't raised again)",
      params: SkillParams,
      responses: returns.ok(SkillDetail),
    },
    async (c, { orgId, skillId }, userId) => c.json(await dismissSkillUpdate(skills(), userId, orgId, skillId), 200),
  );

  workspace.post(
    "/skills/{skillId}/update/reopen",
    {
      summary: "Undo keeping the skill as it is: the update it kept out waits again",
      params: SkillParams,
      responses: returns.ok(SkillDetail),
    },
    async (c, { orgId, skillId }, userId) => c.json(await reopenSkillUpdate(skills(), userId, orgId, skillId), 200),
  );

  workspace.post(
    "/skills/{skillId}/update/undo",
    {
      summary: "Back to the version before its last update from its link",
      params: SkillParams,
      responses: returns.ok(SkillDetail),
    },
    async (c, { orgId, skillId }, userId) => c.json(await undoSkillUpdate(skills(), userId, orgId, skillId), 200),
  );

  workspace.delete(
    "/skills/{skillId}",
    {
      summary: "Delete a skill (agents lose it; installing the same name again brings it back with its assignments)",
      params: SkillParams,
      responses: returns.done,
    },
    async (c, { orgId, skillId }, userId) => {
      await deleteSkill(db, userId, orgId, skillId);
      return c.body(null, 204);
    },
  );

  const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
  const AgentSkill = Skill.extend({ enabled: scalar.boolean });
  workspace.get(
    "/agents/{agentId}/learned-skills",
    {
      summary: "Skills the agent made from its own how-tos, archived ones too, newest first",
      params: AgentParams,
      responses: returns.object({
        skills: z.array(
          Skill.extend({
            body: scalar.text,
            archived: scalar.boolean,
            canChange: described.boolean("The viewer may lock it and undo its changes."),
            canRevert: described.boolean("It has a change of its own to undo."),
          }),
        ),
      }),
    },
    async (c, { orgId, agentId }, userId) => c.json({ skills: await agentMadeSkills(db, userId, orgId, agentId) }, 200),
  );
  workspace.get(
    "/agents/{agentId}/skills",
    {
      summary: "The org's skills with whether this agent has each one on",
      params: AgentParams,
      responses: returns.object({ skills: z.array(AgentSkill) }),
    },
    async (c, { orgId, agentId }, userId) => c.json({ skills: await agentSkillList(db, userId, orgId, agentId) }, 200),
  );

  workspace.put(
    "/agents/{agentId}/skills",
    {
      summary: "Turn skills on or off for an agent (who edits it: its owner, who manages it, its editors)",
      params: AgentParams,
      body: objectBody({ skills: z.array(z.object({ skillId: scalar.uuid, enabled: scalar.boolean })).max(500) }),
      responses: returns.object({ skills: z.array(AgentSkill) }),
    },
    async (c, { orgId, agentId }, userId) => {
      const list = await setAgentSkills(db, userId, orgId, agentId, c.req.valid("json").skills);
      return c.json({ skills: list }, 200);
    },
  );

  const RunParams = OrgParams.extend({ runId: scalar.uuid });
  const RunSkillStep = z.object({
    id: scalar.text,
    kind: z.enum(["app", "shell", "file", "browser", "computer", "delegate", "ai"]),
    summary: scalar.text,
    tool: scalar.optionalText,
    app: scalar.optionalText,
    appLabel: scalar.optionalText,
    read: scalar.boolean,
    deterministic: scalar.boolean,
    consult: scalar.optionalBoolean,
    tries: scalar.optionalNumber,
    input: z.record(scalar.text, z.unknown()).optional(),
    command: scalar.optionalText,
    prompt: scalar.optionalText,
    dependsOn: z.array(scalar.text),
  });
  const RunSkillInputVar = z.object({
    name: scalar.text,
    label: scalar.text,
    example: scalar.text,
    kind: z.enum(["text", "url", "email", "path", "date"]),
  });
  const RunSkillDraft = z
    .object({
      runId: scalar.uuid,
      agentId: scalar.uuid,
      suggestedName: scalar.text,
      suggestedDescription: scalar.text,
      worthy: scalar.boolean,
      steps: z.array(RunSkillStep),
      inputs: z.array(RunSkillInputVar),
      existingSkill: z
        .object({
          id: scalar.uuid,
          name: scalar.text,
          version: scalar.number,
          ownerUserId: scalar.nullableText,
        })
        .nullable(),
    })
    .openapi("RunSkillDraft");
  const SaveRunSkillBody = z.object({
    name: z.string().max(100).optional(),
    description: z.string().max(1024).optional(),
    skip: z.array(z.string().max(40)).max(40).optional(),
    inputs: z
      .record(
        z.string().max(40),
        z.object({
          name: z.string().max(40).optional(),
          label: z.string().max(80).optional(),
          example: z.string().max(200).optional(),
          remove: scalar.optionalBoolean,
        }),
      )
      .optional(),
    extraInputs: z
      .array(
        z.object({
          name: z.string().max(40),
          label: z.string().max(80).optional(),
          example: z.string().max(200).optional(),
        }),
      )
      .max(20)
      .optional(),
    personal: Personal,
    defaultForNewAgents: scalar.optionalBoolean,
  });

  workspace.get(
    "/runs/{runId}/skill-draft",
    {
      summary: "Preview a reusable skill drafted from a completed run's real tool steps",
      params: RunParams,
      responses: returns.ok(RunSkillDraft),
    },
    async (c, { orgId, runId }, userId) => c.json(await draftRunSkill(db, userId, orgId, runId), 200),
  );

  workspace.post(
    "/runs/{runId}/skill",
    {
      summary: "Save a completed run as a reusable skill",
      params: RunParams,
      body: body(SaveRunSkillBody),
      responses: returns.created(SkillDetail),
    },
    async (c, { orgId, runId }, userId) => {
      const saved = await saveRunSkill(skills(), userId, orgId, runId, c.req.valid("json"));
      return c.json(saved, 201);
    },
  );

  return app;
}
