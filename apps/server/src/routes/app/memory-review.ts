import {
  dismissSkillSuggestion,
  getMemoryReviewSettings,
  MisconfiguredError,
  saveSkillSuggestion,
  setMemoryReviewSettings,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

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
    canEdit: z.boolean().openapi({ description: "Whether the caller may change these settings." }),
  })
  .openapi("MemoryReviewSettings");

const SkillSuggestionSaved = z
  .object({
    alreadySaved: z.boolean(),
    action: z.enum(["created", "updated"]),
    skillId: z.uuid(),
    slug: z.string(),
    name: z.string(),
    revision: z.number().int(),
  })
  .openapi("SkillSuggestionSaveResult");

/**
 * Memory reviewer settings and Ask-first skill suggestion actions (docs/adr/doug-0096-memory-reviewer.md).
 */
export function memoryReviewRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/memory-review",
      tags,
      security,
      summary: "Workspace memory reviewer and skill learning settings",
      description: "Needs `configure`.",
      request: { params: OrgParams },
      responses: { 200: json(MemoryReviewView), ...errors },
    }),
    async (c) => c.json(await getMemoryReviewSettings(deps.db, c.get("user").id, c.req.valid("param").orgId), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/memory-review",
      tags,
      security,
      summary: "Update memory review interval and skill learning mode",
      description: "Owners and administrators (`administrator`). Recorded in the audit log.",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            interval: MemoryReviewInterval.optional(),
            skillLearning: SkillLearningMode.optional(),
          }),
        ),
      },
      responses: { 200: json(MemoryReviewView), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await setMemoryReviewSettings(deps.db, c.get("user").id, orgId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/agents/{agentId}/skill-suggestions/{messageId}/save",
      tags,
      security,
      summary: "Save an Ask-first skill suggestion from the background memory reviewer",
      description: "Idempotent: runs the tool-less skill writer without starting a full agent turn.",
      request: {
        params: OrgParams.extend({ agentId: z.uuid(), messageId: z.uuid() }),
        body: body(z.object({})),
      },
      responses: { 200: json(SkillSuggestionSaved), ...errors },
    }),
    async (c) => {
      if (!deps.extras?.context) throw new MisconfiguredError("Model gateway is not configured on this server");
      const { orgId, agentId, messageId } = c.req.valid("param");
      return c.json(
        await saveSkillSuggestion(deps.extras.context, c.get("user").id, orgId, agentId, messageId),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/agents/{agentId}/skill-suggestions/{messageId}/dismiss",
      tags,
      security,
      summary: "Dismiss a pending Ask-first skill suggestion",
      request: {
        params: OrgParams.extend({ agentId: z.uuid(), messageId: z.uuid() }),
        body: body(z.object({})),
      },
      responses: { 200: json(z.object({ dismissed: z.literal(true) })), ...errors },
    }),
    async (c) => {
      const { orgId, messageId } = c.req.valid("param");
      return c.json(await dismissSkillSuggestion(deps.db, c.get("user").id, orgId, messageId), 200);
    },
  );

  return app;
}
