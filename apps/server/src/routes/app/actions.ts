import {
  agentWorkForViewer,
  askWorkspaceAction,
  decideWorkspaceAction,
  getWorkspaceActionCard,
  redoAgentAction,
  undoAgentAction,
  undoMessageActions,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";
import { AgentAction } from "./schemas";

const tags = ["Chat"];

const ForYouItem = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("action"), at: scalar.text, channelId: scalar.uuid, action: AgentAction }),
    z.object({
      type: z.literal("file"),
      at: scalar.text,
      file: z.object({
        id: scalar.uuid,
        kind: z.enum([
          "document",
          "table",
          "diff",
          "html",
          "diagram",
          "file",
          "block",
          "poll",
          "choices",
          "spreadsheet",
          "slides",
          "canvas",
        ]),
        title: scalar.text,
        channelId: scalar.nullableText,
        threadId: scalar.nullableText,
      }),
    }),
    z.object({
      type: z.literal("approval"),
      at: scalar.text,
      approval: z.object({
        id: scalar.uuid,
        title: scalar.text,
        status: z.enum(["pending", "approved", "refused", "expired", "canceled"]),
        channelId: scalar.text,
        threadId: described.nullableText("Where its card is; null: the main timeline."),
        waitingOnYou: described.boolean("Pending, and the viewer may decide it."),
      }),
    }),
  ])
  .openapi("AgentForYouItem");

const WorkspaceActionCard = z
  .object({
    kind: z.literal("workspace_action"),
    forUserId: scalar.text,
    params: z.object({
      action: described.text("The catalog action (`create_role`…): `rightHand.action.{action}`."),
      input: z.record(scalar.text, z.unknown()),
      words: z.record(scalar.text, scalar.text).openapi({ description: "Values for its sentence." }),
      needs: described.nullableText("The key its screen asks for; null: anyone."),
      why: scalar.text,
      refused: described.optionalBoolean("Its screen refused the person it was for: they send it on (`ask`)."),
      self: described.optionalBoolean("It changes whoever applies it (their status…): only the person it was for may."),
    }),
    state: z.enum(["pending", "applied", "dismissed"]),
    decidedByUserId: scalar.nullableText,
    decidedAt: scalar.nullableText,
    askedAt: z.string().nullable().optional(),
  })
  .openapi("WorkspaceActionCard");

/**
 * Act with undo (ADR 0037 round 2): the receipts under an agent's reply.
 * The person the agent worked for, admins and the agent's owner may undo
 * (or redo) while `undoableUntil` has not passed. Conflicts (409):
 * `action.changed_since` (someone changed it after the agent),
 * `action.expired`, `action.already_undone`, `action.not_undone`.
 * Everyone in the channel hears `message.actions`.
 */
export function actionRoutes(deps: AppDeps) {
  const { db } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const undoDeps = { db, pubsub: deps.adapters.pubsub };
  const ActionParams = OrgParams.extend({ actionId: scalar.uuid });

  workspace.post(
    "/actions/{actionId}/undo",
    {
      summary: "Undo a change an agent made (Desfazer)",
      params: ActionParams,
      body: objectBody({}),
      responses: returns.ok(AgentAction),
    },
    async (c, { orgId, actionId }, userId) => c.json(await undoAgentAction(undoDeps, userId, orgId, actionId), 200),
  );

  workspace.post(
    "/actions/{actionId}/redo",
    {
      summary: "Redo a change that was undone (Refazer)",
      params: ActionParams,
      body: objectBody({}),
      responses: returns.ok(AgentAction),
    },
    async (c, { orgId, actionId }, userId) => c.json(await redoAgentAction(undoDeps, userId, orgId, actionId), 200),
  );

  workspace.post(
    "/messages/{messageId}/actions/undo",
    {
      summary: "Undo every change of an agent's reply still undoable, newest first (Desfazer tudo)",
      params: OrgParams.extend({ messageId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.object({
        actions: z.array(AgentAction).openapi({ description: "The message's receipts now." }),
        failed: z
          .array(z.object({ id: scalar.uuid, code: scalar.text, message: scalar.text }))
          .openapi({ description: "Changes that could not be undone (e.g. `action.changed_since`)." }),
      }),
    },
    async (c, { orgId, messageId }, userId) =>
      c.json(await undoMessageActions(undoDeps, userId, orgId, messageId), 200),
  );

  const CardParams = OrgParams.extend({ messageId: scalar.uuid });
  // What the screens' own routes pass: a channel deleted from a card stops its missions and mail triggers too.
  const cardDeps = {
    db,
    pubsub: deps.adapters.pubsub,
    server: {
      publicUrl: deps.config.PUBLIC_URL,
      secret: deps.config.DOUGBOT_SECRET,
      email: {
        delivers: deps.adapters.email.delivers === true,
        ...(deps.wakeWorkers ? { wake: deps.wakeWorkers } : { waitMs: 0 }),
      },
    },
    hub: deps.extras?.sandbox?.machines?.hub ?? null,
    mail: deps.adapters.mail,
  };

  workspace.get(
    "/action-cards/{messageId}",
    {
      summary: "A right hand's card of a workspace change, as it is now",
      description: "For whoever reads its conversation, or whom it was sent to and may make the change.",
      params: CardParams,
      responses: returns.object({
        messageId: scalar.uuid,
        channelId: scalar.uuid,
        threadId: scalar.nullableUuid,
        card: WorkspaceActionCard,
      }),
    },
    async (c, { orgId, messageId }, userId) => c.json(await getWorkspaceActionCard(db, userId, orgId, messageId), 200),
  );

  workspace.post(
    "/action-cards/{messageId}/{decision}",
    {
      summary: "Apply, dismiss or send to whoever may a right hand's card of a workspace change",
      description:
        "`apply` makes the change as you, with the permissions its screen checks, and puts its receipt (with Undo) on " +
        "the card; `dismiss` is for the person it was for or anyone who may; `ask` sends it to whoever may (the person " +
        "it was for, when they can't). 409 `action_card.decided` once decided. A card that must be read before it is " +
        "applied (an invitation's addresses and roles, an API key's removal) takes `apply` only with `knows`: 409 " +
        "`action_card.update_app` without it.",
      params: CardParams.extend({ decision: z.enum(["apply", "dismiss", "ask"]) }),
      body: objectBody({
        knows: z
          .string()
          .max(64)
          .optional()
          .openapi({
            description:
              "With `apply`: the card's catalog action, sent by an app that shows what that action does in its " +
              "own words. An app that would show only a plain sentence sends nothing.",
          }),
      }),
      responses: returns.object({ card: WorkspaceActionCard }),
    },
    async (c, { orgId, messageId, decision }, userId) => {
      const { knows } = c.req.valid("json");

      const card =
        decision === "ask"
          ? await askWorkspaceAction(cardDeps, userId, orgId, messageId)
          : await decideWorkspaceAction(cardDeps, userId, orgId, messageId, decision, knows);
      // What an applied card queued (an invitation's email) goes out now, not at the workers' next look.
      if (decision === "apply") deps.wakeWorkers?.();
      return c.json({ card }, 200);
    },
  );

  workspace.get(
    "/agents/{agentId}/for-you",
    {
      summary: "What an agent did for the viewer: their receipts, its files in shared conversations, approvals",
      description:
        "Newest first. Receipts of runs the viewer asked for (not undone, memory left out), files the agent made " +
        "in conversations the viewer shares with it, approvals the viewer decided or may decide now.",
      params: OrgParams.extend({ agentId: scalar.uuid }),
      query: z.object({ limit: z.coerce.number().int().min(1).max(50).optional() }),
      responses: returns.object({
        items: z.array(ForYouItem),
        monthCount: described.number("Items since the first day of this month (UTC)."),
      }),
    },
    async (c, { orgId, agentId }, userId) => {
      const { limit } = c.req.valid("query");
      return c.json(await agentWorkForViewer(db, userId, orgId, agentId, { limit }), 200);
    },
  );

  return app;
}
