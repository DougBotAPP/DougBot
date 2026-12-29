import {
  blockPerson,
  listBlocked,
  REPORT_NOTE_MAX,
  REPORT_REASONS,
  REPORTS_PER_HOUR,
  reportMessage,
  unblockPerson,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { apiError } from "../../http/errors";
import { version } from "../../version";
import { type AppDeps, errors, json, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Safety"];
const ReportParams = OrgParams.extend({ channelId: scalar.uuid, messageId: scalar.uuid });
const BlockParams = OrgParams.extend({ userId: z.string().min(1).max(200) });
/** A report is a word and a short note: nothing near the general cap. */
const REPORT_BODY_MAX = 4 * 1024;

const BlockedPerson = z
  .object({ userId: scalar.text, name: scalar.text, blockedAt: scalar.text })
  .openapi("BlockedPerson");

/**
 * Reporting a message and blocking a person (docs/adr/doug-0120-report-and-block.md): what the app stores ask of a place
 * where people and AI agents write.
 */
export function safetyRoutes(deps: AppDeps) {
  const { db, config, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const support = config.SUPPORT_EMAIL
    ? {
        to: config.SUPPORT_EMAIL,
        publicUrl: config.PUBLIC_URL,
        clientCode: config.DOUG_CLIENT_CODE ?? null,
        version,
      }
    : undefined;
  app.use(
    "/organizations/:orgId/channels/:channelId/messages/:messageId/report",
    bodyLimit({
      maxSize: REPORT_BODY_MAX,
      onError: (c) => apiError(c, 413, "payload_too_large", "The report is too large"),
    }),
  );

  workspace.post(
    "/channels/{channelId}/messages/{messageId}/report",
    {
      summary: "Report a message (a person's or an agent's)",
      description:
        "Anyone who reads the conversation. One report per person and message: `reported` is false when it was already sent. " +
        "The workspace's administrators see it in the audit log, and whoever runs the server by email (`SUPPORT_EMAIL`).",
      params: ReportParams,
      body: objectBody({
        reason: z.enum(REPORT_REASONS),
        note: z.string().max(REPORT_NOTE_MAX).optional(),
      }),
      responses: { 200: json(z.object({ reported: scalar.boolean })), 429: errors[400], ...errors },
    },
    async (c, { orgId, channelId, messageId }, userId) => {
      if (!(await adapters.rateLimiter.consume(`report:${userId}`, REPORTS_PER_HOUR)).allowed)
        return apiError(c, 429, "rate_limited", "Too many reports for now") as never;
      const input = c.req.valid("json");
      return c.json(await reportMessage({ db, support }, userId, orgId, channelId, messageId, input), 200);
    },
  );

  workspace.get(
    "/blocks",
    {
      summary: "The people I blocked in this workspace",
      responses: returns.object({ blocks: z.array(BlockedPerson) }),
    },
    async (c, { orgId }, userId) => c.json({ blocks: await listBlocked(db, userId, orgId) }, 200),
  );

  workspace.put(
    "/blocks/{userId}",
    {
      summary: "Block a member",
      description:
        "No DM either way between the two, and nothing they do reaches me as a notification. Blocking again changes nothing.",
      params: BlockParams,
      responses: returns.done,
    },
    async (c, { orgId, userId }, viewerId) => {
      await blockPerson(db, viewerId, orgId, userId);
      return c.body(null, 204);
    },
  );

  workspace.delete(
    "/blocks/{userId}",
    {
      summary: "Unblock a person",
      params: BlockParams,
      responses: returns.done,
    },
    async (c, { orgId, userId }, viewerId) => {
      await unblockPerson(db, viewerId, orgId, userId);
      return c.body(null, 204);
    },
  );

  return app;
}
