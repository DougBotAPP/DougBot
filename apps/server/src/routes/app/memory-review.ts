import {
  applyMemoryCleanup,
  dismissSkillSuggestion,
  getMemoryReviewSettings,
  latestMemoryCleanupProposal,
  MisconfiguredError,
  proposeMemoryCleanup,
  revertMemoryCleanup,
  saveSkillSuggestion,
  setMemoryReviewSettings,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Knowledge"];

const MemoryReviewInterval = z.union([z.literal(0), z.literal(10), z.literal(20), z.literal(40)]);
const SkillLearningMode = z.enum(["automatic", "ask", "off"]);

const MemoryReviewView = z
  .object({
    interval: MemoryReviewInterval.openapi({
      description: "Turns between background memory reviews per conversation (`0` means off).",
    }),
    skillLearning: SkillLearningMode.openapi({
      description: "How reusable how-tos become skills (`automatic`, `ask`, or `off`).",
    }),
    canEdit: described.boolean("Whether the caller may change these settings."),
  })
  .openapi("MemoryReviewSettings");

const SkillSuggestionSaved = z
  .object({
    alreadySaved: scalar.boolean,
    action: z.enum(["created", "updated"]),
    skillId: scalar.uuid,
    slug: scalar.text,
    name: scalar.text,
    revision: scalar.integer,
  })
  .openapi("SkillSuggestionSaveResult");

const CleanupProposal = z
  .object({
    id: scalar.uuid,
    orgId: scalar.uuid,
    agentId: scalar.uuid,
    status: z.enum(["proposed", "applied", "reverted", "dismissed"]),
    plan: z.record(scalar.text, z.unknown()),
    snapshot: z.record(scalar.text, z.unknown()).nullable(),
    decidedBy: scalar.nullableText,
    createdAt: scalar.text,
    appliedAt: scalar.nullableText,
    revertedAt: scalar.nullableText,
  })
  .openapi("MemoryCleanupProposal");

function serializeProposal(row: Awaited<ReturnType<typeof proposeMemoryCleanup>>) {
  return {
    id: row.id,
    orgId: row.orgId,
    agentId: row.agentId,
    status: row.status,
    plan: row.plan as unknown as Record<string, unknown>,
    snapshot: (row.snapshot as unknown as Record<string, unknown> | null) ?? null,
    decidedBy: row.decidedBy,
    createdAt: row.createdAt.toISOString(),
    appliedAt: row.appliedAt ? row.appliedAt.toISOString() : null,
    revertedAt: row.revertedAt ? row.revertedAt.toISOString() : null,
  };
}

/**
 * Memory reviewer settings and Ask-first skill suggestion actions (docs/adr/doug-0096-memory-reviewer.md).
 */
export function memoryReviewRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/memory-review",
    {
      summary: "Workspace memory reviewer and skill learning settings",
      description: "Needs `configure`.",
      responses: returns.ok(MemoryReviewView),
    },
    async (c, { orgId }, userId) => c.json(await getMemoryReviewSettings(deps.db, userId, orgId), 200),
  );

  workspace.put(
    "/memory-review",
    {
      summary: "Update memory review interval and skill learning mode",
      description: "Owners and administrators (`administrator`). Recorded in the audit log.",
      body: objectBody({
        interval: MemoryReviewInterval.optional(),
        skillLearning: SkillLearningMode.optional(),
      }),
      responses: returns.ok(MemoryReviewView),
    },
    async (c, { orgId }, userId) =>
      c.json(await setMemoryReviewSettings(deps.db, userId, orgId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/agents/{agentId}/skill-suggestions/{messageId}/save",
    {
      summary: "Save an Ask-first skill suggestion from the background memory reviewer",
      description:
        "Requires edit rights on the agent. Idempotent: runs the tool-less skill writer without starting a full agent turn.",
      params: OrgParams.extend({ agentId: scalar.uuid, messageId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.ok(SkillSuggestionSaved),
    },
    async (c, params, userId) => {
      if (!deps.extras?.context) {
        throw new MisconfiguredError("Model gateway is not configured on this server", "gateway.unconfigured");
      }
      const { orgId, agentId, messageId } = params;
      return c.json(await saveSkillSuggestion(deps.extras.context, userId, orgId, agentId, messageId), 200);
    },
  );

  workspace.post(
    "/agents/{agentId}/skill-suggestions/{messageId}/dismiss",
    {
      summary: "Dismiss a pending Ask-first skill suggestion",
      description: "Requires edit rights on the agent.",
      params: OrgParams.extend({ agentId: scalar.uuid, messageId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.object({ dismissed: z.literal(true) }),
    },
    async (c, { orgId, agentId, messageId }, userId) =>
      c.json(await dismissSkillSuggestion(deps.db, userId, orgId, agentId, messageId), 200),
  );

  workspace.post(
    "/agents/{agentId}/memory-cleanup/propose",
    {
      summary: "Propose a one-time reversible memory cleanup for an agent (read-only until applied)",
      description: "Owners and administrators (`administrator`). Mutates nothing in `context_items` or `agents`.",
      params: OrgParams.extend({ agentId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.ok(CleanupProposal),
    },
    async (c, params, userId) => {
      if (!deps.extras?.context) {
        throw new MisconfiguredError("Model gateway is not configured on this server", "gateway.unconfigured");
      }
      const { orgId, agentId } = params;
      const row = await proposeMemoryCleanup(deps.extras.context, userId, orgId, agentId);
      return c.json(serializeProposal(row), 200);
    },
  );

  workspace.get(
    "/agents/{agentId}/memory-cleanup/latest",
    {
      summary: "Read the latest one-time memory cleanup proposal for an agent",
      description: "Owners and administrators (`administrator`).",
      params: OrgParams.extend({ agentId: scalar.uuid }),
      responses: returns.object({ proposal: CleanupProposal.nullable() }),
    },
    async (c, { orgId, agentId }, userId) => {
      const row = await latestMemoryCleanupProposal(deps.db, userId, orgId, agentId);
      return c.json({ proposal: row ? serializeProposal(row) : null }, 200);
    },
  );

  workspace.post(
    "/memory-cleanup/{proposalId}/apply",
    {
      summary: "Apply a proposed memory cleanup (stores snapshot for byte-for-byte revert)",
      description: "Owners and administrators (`administrator`).",
      params: OrgParams.extend({ proposalId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.ok(CleanupProposal),
    },
    async (c, { orgId, proposalId }, userId) => {
      const row = await applyMemoryCleanup(deps.db, userId, orgId, proposalId);
      return c.json(serializeProposal(row), 200);
    },
  );

  workspace.post(
    "/memory-cleanup/{proposalId}/revert",
    {
      summary: "Revert an applied memory cleanup byte-for-byte from its snapshot",
      description: "Owners and administrators (`administrator`).",
      params: OrgParams.extend({ proposalId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.ok(CleanupProposal),
    },
    async (c, { orgId, proposalId }, userId) => {
      const row = await revertMemoryCleanup(deps.db, userId, orgId, proposalId);
      return c.json(serializeProposal(row), 200);
    },
  );

  return app;
}
