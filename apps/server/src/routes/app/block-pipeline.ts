import { ApprovalPortalError, createFfmpegVideoCopies } from "@dougbot/adapters";
import {
  approveBlockPipeline,
  type ContentPipelineDeps,
  executeBlockPipeline,
  orchestrateBlockNextStep,
} from "@dougbot/engine";
import { CONTENT_KINDS, PIPELINE_ACTIONS, PIPELINE_STAGES } from "@dougbot/ui/blocks/pipeline";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiError, errorResponse } from "../../http/errors";
import { BlockState } from "./artifacts";
import { type AppDeps, described, errors, json, objectBody, organizationRoutes, pathUuid, scalar } from "./context";
import { PORTAL_SENDS_PER_PERSON } from "./portal";

const tags = ["Artifacts"];

const Params = z.object({
  orgId: pathUuid("orgId"),
  artifactId: pathUuid("artifactId"),
});

/** The same ids either portal mints (`c-…`, `l-…`) or the server's own portal's UUIDs (ADR 9001, doug-0031). */
const portalId = (prefix: string) =>
  z
    .string()
    .regex(
      new RegExp(`^(?:${prefix}-[0-9a-f]{6,32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`, "i"),
    );
const ClientId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const ProducerId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ProducerKind = z.enum(["agent", "person"]);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const RequestId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,80}$/)
  .openapi({ description: "Made by the app for one press: the same id twice does the step once." });
const PostType = z.enum(["reel", "carousel", "image", "story"]);
const Action = z.enum(PIPELINE_ACTIONS);
const Stage = z.enum(PIPELINE_STAGES);
const Kind = z.enum(CONTENT_KINDS);
const Source = z.enum(["jev", "llm", "rules"]);

const Execution = z
  .object({
    id: scalar.text,
    clientRequestId: scalar.optionalText,
    action: Action,
    cardId: z.string().nullable().optional(),
    client: z.string().nullable().optional(),
    listId: z.string().nullable().optional(),
    listName: z.string().nullable().optional(),
    taskId: z.string().nullable().optional(),
    taskNumber: z.number().nullable().optional(),
    agentId: z.string().nullable().optional(),
    agentName: z.string().nullable().optional(),
    postId: z.string().nullable().optional(),
    filesCount: scalar.optionalNumber,
    createdCards: z
      .array(
        z.object({
          cardId: scalar.text,
          title: scalar.text,
          listName: z.string().nullable().optional(),
          agentName: z.string().nullable().optional(),
        }),
      )
      .optional(),
    at: scalar.text,
    by: scalar.text,
    byName: scalar.optionalText,
  })
  .openapi("BlockPipelineExecution");

const Persisted = z
  .object({
    contentKind: Kind,
    stage: Stage,
    approvedAt: z.string().nullable().optional(),
    approvedBy: z.string().nullable().optional(),
    approvedByName: z.string().nullable().optional(),
    approvedLabel: z.string().nullable().optional(),
    awaitingNextStep: scalar.optionalBoolean,
    cardId: z.string().nullable().optional(),
    client: z.string().nullable().optional(),
    listId: z.string().nullable().optional(),
    listName: z.string().nullable().optional(),
    taskId: z.string().nullable().optional(),
    taskNumber: z.number().nullable().optional(),
    agentId: z.string().nullable().optional(),
    agentName: z.string().nullable().optional(),
    postId: z.string().nullable().optional(),
    pendingKey: z.string().nullable().optional(),
    lastSource: Source.optional(),
    lastConfidence: scalar.optionalNumber,
    executions: z.array(Execution),
  })
  .openapi("BlockPipelineState");

const LinkedCard = z
  .object({
    id: scalar.text,
    client: scalar.text,
    title: scalar.text,
    type: PostType,
    state: z.enum(["todo", "doing"]),
    listId: scalar.nullableText,
    listName: scalar.nullableText,
    produceOn: scalar.nullableText,
    date: scalar.nullableText,
    taskId: scalar.nullableText,
    taskNumber: scalar.nullableNumber,
    memberIds: z.array(scalar.text),
    filesCount: scalar.number,
    itemId: scalar.nullableText,
  })
  .openapi("BlockPipelineLinkedCard");

const Plan = z
  .object({
    artifactId: scalar.text,
    version: scalar.number,
    applicable: described.boolean("False: the block holds no content to produce (no panel)."),
    contentKind: Kind,
    stage: Stage,
    approved: scalar.boolean,
    approvedAt: scalar.nullableText,
    approvedByName: scalar.nullableText,
    portalEnabled: scalar.boolean,
    canAssignWork: scalar.boolean,
    steps: z.array(
      z.object({
        id: Stage,
        label: scalar.text,
        status: z.enum(["done", "current", "upcoming"]),
        ownerHint: scalar.optionalText,
      }),
    ),
    recommendation: z.object({
      action: Action,
      agentId: scalar.nullableText,
      agentName: scalar.nullableText,
      agentHandle: scalar.nullableText,
      client: scalar.nullableText,
      clientName: scalar.nullableText,
      listId: scalar.nullableText,
      listName: scalar.nullableText,
      cardId: scalar.nullableText,
      headline: scalar.text,
      reason: scalar.text,
      ctaLabel: scalar.text,
      secondaryAction: Action.nullable(),
      secondaryLabel: scalar.nullableText,
      alternativeAgents: z
        .array(z.object({ id: scalar.text, kind: ProducerKind, name: scalar.text, handle: scalar.text }))
        .optional(),
      source: Source.openapi({
        description: "Who decided: Jev, the workspace's model, or the rules when neither answered.",
      }),
      confidence: scalar.number,
      latencyMs: scalar.number,
    }),
    cardPreview: z.object({
      title: scalar.text,
      type: PostType,
      caption: scalar.text,
      descriptionPreview: scalar.text,
      slidesCount: scalar.number,
      scenesCount: scalar.number,
      hasArtNotes: scalar.boolean,
    }),
    linkedCard: LinkedCard.nullable(),
    options: z.object({
      agents: z.array(
        z.object({
          id: scalar.text,
          kind: ProducerKind.optional(),
          name: scalar.text,
          handle: scalar.text,
          role: scalar.text,
          line: scalar.text,
          houseTemplate: scalar.nullableText,
          look: z.object({ color: scalar.text, eyes: scalar.text, accessory: scalar.text }).nullable(),
          avatarUrl: z.string().nullable().optional(),
          suggestedReason: z.string().nullable().optional(),
        }),
      ),
      clients: z.array(
        z.object({ client: scalar.text, name: scalar.text, handle: scalar.nullableText, color: scalar.nullableText }),
      ),
      listsByClient: z.record(
        scalar.text,
        z.array(
          z.object({
            id: scalar.text,
            client: scalar.text,
            name: scalar.text,
            label: scalar.text,
            week: z.object({ from: scalar.text, to: scalar.text }).nullable(),
            cardCount: scalar.number,
            isCurrentWeek: scalar.boolean,
          }),
        ),
      ),
      existingCards: z.array(LinkedCard),
      attachableFiles: z.array(
        z.object({
          id: scalar.text,
          title: scalar.text,
          contentType: scalar.nullableText,
          kind: scalar.text,
          preselected: scalar.boolean,
        }),
      ),
    }),
    persisted: Persisted.nullable(),
  })
  .openapi("BlockPipelinePlan");

const busy = errorResponse(
  "Another step of this block is running (`pipeline.busy`), the request was used for another step (`pipeline.conflict`), or the step was done but the block could not record it (`pipeline.state_save_failed`)",
);

/** Smaller copies of long videos sent to the client, made the way the portal's own send makes them. */
const pipelineVideoCopies = createFfmpegVideoCopies();
const limited = errorResponse("Too many at once (`rate_limited`)");
const unavailable = errorResponse("The approval portal isn't available right now (`portal.unavailable`)");

/**
 * A content block's next step (docs/adr/doug-0152-jev-content-pipeline.md): the plan under the block (what Jev
 * suggests and the choices), a person's approval from one of its buttons, and the step a person confirmed, once.
 */
export function blockPipelineRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const pipeline = (): ContentPipelineDeps => {
    const a = deps.extras?.artifacts;
    if (!a) throw new Error("artifacts are not configured on this server");
    return {
      ...a,
      pubsub: deps.adapters.pubsub,
      // The whole portal: the engine narrows it to what the person may see (no finance but for administrators).
      portal: deps.adapters.approvalPortal ?? null,
      judge: deps.extras?.context?.judge,
      log: deps.log,
      videoCopies: pipelineVideoCopies,
    };
  };
  const tooFast = async (key: string, limit: number) =>
    !(await deps.adapters.rateLimiter.consume(key, { limit, windowMs: 10_000 })).allowed;
  /** The portal's own refusal as an answer, instead of a 500: its words when it said no, 502 when it didn't answer. */
  const refused = <C extends Context>(c: C, error: unknown) => {
    if (!(error instanceof ApprovalPortalError)) throw error;
    deps.log?.warn("approval portal call failed", { status: error.status, error: error.message });
    return error.status >= 400 && error.status < 500 && error.status !== 401
      ? apiError(c, 400, "portal.refused", error.message)
      : apiError(c, 502, "portal.unavailable", "The approval portal isn't available right now");
  };

  workspace.post(
    "/blocks/{artifactId}/pipeline/plan",
    {
      summary:
        "A content block's next step: its stage, what Jev suggests and the choices (agents, clients, weeks, files)",
      description:
        "Read only. A block with no content to produce answers `applicable: false`. `refresh` decides again instead of reading the last decision.",
      params: Params,
      body: objectBody({
        version: z.number().int().min(1).optional(),
        refresh: scalar.optionalBoolean,
      }),
      responses: { 200: json(Plan), ...errors, 429: limited, 502: unavailable },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      if (await tooFast(`block-pipeline-plan:${user.id}`, 60)) return apiError(c, 429, "rate_limited", "Slow down");
      try {
        return c.json(await orchestrateBlockNextStep(pipeline(), user.id, orgId, artifactId, c.req.valid("json")), 200);
      } catch (error) {
        return refused(c, error);
      }
    },
  );

  workspace.post(
    "/blocks/{artifactId}/pipeline/approve",
    {
      summary: "Approve a content block's work from one of its buttons: the block then waits on its next step",
      description:
        "Kept in the block's state for everyone (`block.state`, `_pipeline`), which the agents read too: they leave the next step to the panel.",
      params: Params,
      body: objectBody({
        version: z.number().int().min(1),
        clientRequestId: RequestId,
        label: z.string().max(200).nullable().optional(),
        say: z.string().max(4000).nullable().optional(),
        buttonKey: z.string().max(120).nullable().optional(),
      }),
      responses: {
        200: json(z.object({ ok: z.literal(true), block: BlockState, plan: Plan })),
        ...errors,
        429: limited,
        502: unavailable,
      },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      if (await tooFast(`block-pipeline-approve:${user.id}`, 30)) return apiError(c, 429, "rate_limited", "Slow down");
      try {
        return c.json(await approveBlockPipeline(pipeline(), user.id, orgId, artifactId, c.req.valid("json")), 200);
      } catch (error) {
        return refused(c, error);
      }
    },
  );

  workspace.post(
    "/blocks/{artifactId}/pipeline/execute",
    {
      summary: "Do the next step a person confirmed for a content block, once per request",
      description:
        "A card in Gestão (with its producer), files on the card the work has, the client's approval, a hand-off in the conversation, or one card per chosen post. Gestão's steps need `assign_work`. The same `clientRequestId` answers what was done with `deduplicated: true`; another step still running is `409 pipeline.busy`.",
      params: Params,
      body: objectBody({
        version: z.number().int().min(1),
        clientRequestId: RequestId,
        action: Action,
        agentId: ProducerId.nullable().optional(),
        client: ClientId.nullable().optional(),
        listId: portalId("l").nullable().optional(),
        newListName: z.string().trim().min(1).max(80).nullable().optional(),
        newListWeek: z.object({ from: Day, to: Day }).nullable().optional(),
        cardId: portalId("c").nullable().optional(),
        title: z.string().max(120).nullable().optional(),
        caption: z.string().max(5000).nullable().optional(),
        produceOn: Day.nullable().optional(),
        postDate: z.string().max(40).nullable().optional(),
        note: z.string().max(2000).nullable().optional(),
        artifactIds: z.array(scalar.uuid).max(20).optional(),
        sendToClient: scalar.optionalBoolean,
      }),
      responses: {
        200: json(
          z.object({
            ok: z.literal(true),
            deduplicated: scalar.boolean,
            execution: Execution,
            block: BlockState,
            plan: Plan,
          }),
        ),
        ...errors,
        409: busy,
        429: limited,
        502: unavailable,
      },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      if (await tooFast(`block-pipeline-execute:${user.id}`, 20)) return apiError(c, 429, "rate_limited", "Slow down");
      const input = c.req.valid("json");
      // A send to the client's approval counts against the same per-person limit as the portal's own sends.
      if (
        (input.action === "send_to_client_portal" || input.sendToClient === true) &&
        !(await deps.adapters.rateLimiter.consume(`portal-send:${user.id}`, PORTAL_SENDS_PER_PERSON)).allowed
      ) {
        return apiError(c, 429, "rate_limited", "Too many sends for approval, wait a minute");
      }
      try {
        const done = await executeBlockPipeline(pipeline(), user.id, orgId, artifactId, input);
        deps.wakeWorkers?.();
        return c.json(done, 200);
      } catch (error) {
        return refused(c, error);
      }
    },
  );

  return app;
}
