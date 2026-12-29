import { answerQuestion, dismissQuestion, getQuestion, MAX_MESSAGE_LENGTH } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Chat"];

const AgentQuestion = z
  .object({
    id: scalar.uuid,
    agentId: scalar.uuid,
    channelId: scalar.uuid,
    threadId: scalar.nullableUuid,
    messageId: scalar.nullableUuid,
    text: scalar.text,
    choices: z.array(scalar.text).nullable(),
    requestedForUserId: described.nullableText("The one person who may answer it; null: anyone in the conversation."),
    status: z.enum(["open", "answered"]),
    answer: scalar.nullableText,
    answeredByUserId: scalar.nullableText,
    answeredAt: described.nullableText("When a person answered or skipped it."),
    dismissed: z.literal(true).optional(),
  })
  .openapi("AgentQuestion");

const QuestionParams = OrgParams.extend({ questionId: scalar.uuid });

/**
 * Questions agents ask people (`ask_user`). The run waits until someone
 * answers here or replies in the thread; after 24 hours it goes on without
 * an answer.
 */
export function questionRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/questions/{questionId}",
    {
      summary: "A question an agent asked",
      params: QuestionParams,
      responses: returns.ok(AgentQuestion),
    },
    async (c, { orgId, questionId }, userId) => c.json(await getQuestion(db, userId, orgId, questionId), 200),
  );

  workspace.post(
    "/questions/{questionId}/answer",
    {
      summary: "Answer an agent's question (a choice, text, or both); the agent continues",
      params: QuestionParams,
      body: objectBody({
        choice: z.string().max(200).optional(),
        text: z.string().max(MAX_MESSAGE_LENGTH).optional(),
      }),
      responses: returns.ok(AgentQuestion),
    },
    async (c, { orgId, questionId }, userId) => {
      const answered = await answerQuestion(
        { db, pubsub: adapters.pubsub },
        userId,
        orgId,
        questionId,
        c.req.valid("json"),
      );
      return c.json(answered, 200);
    },
  );

  workspace.post(
    "/questions/{questionId}/dismiss",
    {
      summary: "Skip an agent's question; the agent continues without an answer",
      params: QuestionParams,
      responses: returns.ok(AgentQuestion),
    },
    async (c, { orgId, questionId }, userId) =>
      c.json(await dismissQuestion({ db, pubsub: adapters.pubsub }, userId, orgId, questionId), 200),
  );

  return app;
}
