import { connectorOAuthApps } from "@dougbot/config";
import {
  APPROVAL_REASON_MAX,
  type ApprovalEdits,
  askGoogleDocPassage,
  COVER_MODES,
  cancelAheadApproval,
  composioConnectorsOf,
  decideApproval,
  decideApprovals,
  endCover,
  getApproval,
  getMyCovers,
  getRightHandApprovals,
  googleDocByLink,
  googleDocPassages,
  googleDocPicture,
  googleDocRequests,
  googleDocsForPerson,
  googleDocUndoPreview,
  googleDocView,
  googleFileEditRule,
  googleSlideRequests,
  listApprovalRules,
  listApprovals,
  memoryJudging,
  RIGHT_HAND_CAPS,
  redoGoogleDocAction,
  redoGoogleSlideAction,
  removeApprovalRule,
  requirePermission,
  setMyCover,
  setRightHandApprovals,
  undoGoogleDocEdit,
  undoRightHandDecision,
  withdrawGoogleDocActions,
  withdrawGoogleSlideActions,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import { matchesIfNoneMatch } from "../../http/etag";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  security,
  sessionRoutes,
} from "./context";

const tags = ["Approvals"];

/** Where an approval asked while nobody watched comes from (ADR 0053 §8): a routine, or unattended work. */
export const ApprovalOrigin = z.union([
  z.object({ kind: z.literal("routine"), routineId: z.string(), routineName: z.string() }),
  z.object({ kind: z.literal("unattended") }),
]);

/** The email a mail approval writes, as its card shows it. */
export const ApprovalEmail = z
  .object({
    verb: z.enum(["draft", "send", "reply", "forward"]),
    mailbox: z.string().openapi({ example: "support@acme.com" }),
    provider: z.string().nullable().openapi({ example: "iCloud" }),
    from: z.string(),
    to: z.array(z.string()),
    cc: z.array(z.string()),
    bcc: z.array(z.string()),
    attachments: z.array(z.string()).optional(),
    files: z
      .array(
        z.object({
          name: z.string().openapi({ description: "Empty: nothing says it." }),
          contentType: z.string().nullable(),
          bytes: z.number().nullable(),
          artifactId: z.string().nullable().openapi({ description: "The Drive file it is, when it is one." }),
        }),
      )
      .optional(),
    replyTo: z.array(z.string()).optional(),
    scheduledAt: z.string().optional().openapi({ description: "When it would be sent, as the call says it." }),
    subject: z.string(),
    body: z.string().openapi({ description: "The text, cut after 1500 characters." }),
    original: z
      .object({ subject: z.string(), from: z.string().nullable() })
      .nullable()
      .openapi({ description: "The message it answers or forwards." }),
  })
  .openapi("ApprovalEmail");

/** What its approver may edit before approving (docs/adr/doug-0131-editable-approval-drafts.md). */
export const ApprovalDraft = z
  .object({
    subject: z
      .object({ value: z.string(), maxLength: z.number().int(), required: z.boolean() })
      .nullable()
      .openapi({ description: "Null: this call's subject can't change (a reply keeps its thread's)." }),
    body: z.object({ value: z.string(), maxLength: z.number().int(), required: z.boolean() }),
    bcc: z.object({ value: z.array(z.string()), max: z.number().int() }).nullable(),
    from: z
      .object({ value: z.string(), options: z.array(z.string()) })
      .nullable()
      .openapi({ description: "The addresses the agent may send this from, when there is a choice." }),
  })
  .openapi("ApprovalDraft");

/** The approver's changes: only the fields the approval's `editableDraft` offers; any other key is refused. */
const DraftEdits = z
  .strictObject({
    subject: z.string().max(998).optional(),
    body: z.string().max(100_000).optional(),
    bcc: z.array(z.string().max(320)).max(50).optional(),
    from: z.string().max(320).optional(),
  })
  .openapi("ApprovalDraftEdits");

const PreviewText = z.object({ lead: z.string(), text: z.string(), tail: z.string() });

const PreviewChange = z.object({
  kind: z.enum(["replace", "insert", "delete", "format", "restore"]),
  before: PreviewText,
  after: PreviewText,
  image: z
    .object({
      artifactId: z.uuid(),
      version: z.number().int(),
      name: z.string(),
      width: z.number(),
      height: z.number(),
    })
    .optional()
    .openapi({ description: "The Drive picture it puts in or takes out; its size on the page, in points." }),
  slide: z
    .object({
      number: z.number().int(),
      pageId: z.string().optional(),
      picture: z
        .object({
          png: z.string(),
          corners: z.array(z.tuple([z.number(), z.number()])),
        })
        .optional(),
      what: z.enum(["text", "slide_added", "slide_removed", "slide_moved", "item_added", "item_removed", "look"]),
      role: z.string().nullable(),
      links: z.array(z.string()).optional(),
      seen: z.string().optional(),
    })
    .optional()
    .openapi({ description: "Where on a Google Slides presentation, and what kind of thing changes there." }),
  format: z
    .object({
      bold: z.boolean().optional(),
      italic: z.boolean().optional(),
      heading: z.string().optional(),
      bullets: z.boolean().optional(),
      alignment: z.string().optional(),
      spaceBefore: z.number().nullable().optional(),
      spaceAfter: z.number().nullable().optional(),
    })
    .optional(),
});

/** What a call will change, as its card shows it before anyone decides (docs/adr/doug-0233-google-docs-edits.md). */
const ApprovalPreview = z
  .object({
    target: z.object({
      kind: z.string().openapi({ description: "What it acts on: `google_doc` or `google_slides`." }),
      title: z.string(),
      url: z.string().nullable(),
      account: z.string().nullable().openapi({ description: "The account it goes through (a Google email)." }),
    }),
    changes: z.array(PreviewChange),
  })
  .openapi("ApprovalPreview");

const GoogleDocSegment = z.object({
  text: z.string(),
  bold: z.literal(true).optional(),
  italic: z.literal(true).optional(),
  mark: z.enum(["pending", "changed", "removed"]).optional(),
  by: z.string().optional().openapi({ description: "Whose edit marks it, by the agent's name." }),
  image: z
    .object({
      approvalId: z.uuid(),
      artifactId: z.uuid(),
      name: z.string(),
      width: z.number(),
      height: z.number(),
    })
    .optional()
    .openapi({ description: "The Drive picture that stands or will stand here; its size on the page, in points." }),
});

/** A Google Doc as the panel beside the conversation shows it (docs/adr/doug-0233-google-docs-edits.md, step 2). */
const GoogleDocView = z
  .object({
    approvalId: z
      .uuid()
      .nullable()
      .openapi({ description: "The edit it shows. Null: opened by its link, no edit on it." }),
    documentId: z.string(),
    tabId: z.string().nullable(),
    title: z.string(),
    url: z.string(),
    account: z.string().nullable(),
    revisionId: z.string(),
    state: z
      .enum(["open", "pending", "applied", "changed_since", "undone", "stale", "not_written", "closed"])
      .openapi({ description: "`stale`/`not_written`: someone changed the very excerpt the edit would change." }),
    editId: z.string().nullable(),
    canUndo: z.boolean(),
    paragraphs: z.array(
      z.object({ heading: z.string().nullable(), bullet: z.boolean(), segments: z.array(GoogleDocSegment) }),
    ),
    marks: z.number().int(),
    truncated: z.boolean(),
    readAt: z.string(),
  })
  .openapi("GoogleDocView");

/** "Alterações": what was asked on a Google Doc in a conversation, action by action (doug-0233, decision 13). */
const GoogleDocRequests = z
  .object({
    documentId: z.string(),
    requests: z.array(
      z.object({
        id: z.string(),
        asked: z
          .object({ messageId: z.uuid(), text: z.string(), by: z.string().nullable() })
          .nullable()
          .openapi({ description: "The message that started it, when a person wrote it in this conversation." }),
        why: z.string().nullable(),
        agent: z.object({ id: z.uuid(), name: z.string() }).nullable(),
        at: z.string(),
        actions: z.array(
          z.object({
            id: z.string(),
            approvalId: z.uuid().nullable(),
            editId: z.uuid().nullable(),
            index: z.number().int(),
            change: PreviewChange,
            state: z.enum(["waiting", "done", "redone", "withdrawn", "changed", "not_applied"]),
            settledAt: z.string().nullable(),
            canWithdraw: z.boolean(),
            canRedo: z.boolean(),
            noWayBack: z.boolean().optional().openapi({ description: "Google can't bring back what was there." }),
            redoneBy: z.string().optional(),
            together: z
              .array(z.number().int())
              .openapi({ description: "Other actions of the same edit that touch it: they go back with it." }),
          }),
        ),
      }),
    ),
    unread: z.boolean().openapi({ description: "The document couldn't be read now: nothing can be put back." }),
  })
  .openapi("GoogleDocRequests");

const PointVersion = z.string().regex(/^[a-f0-9]{64}$/);
export const Approval = z
  .object({
    id: z.uuid(),
    pointVersion: PointVersion.optional(),
    clickVersion: PointVersion.optional(),
    runId: z.uuid().nullable().openapi({ description: "Null when a mission's executor asked (`missionId`)." }),
    missionId: z.uuid().nullable(),
    agentId: z.uuid(),
    channelId: z.uuid(),
    threadId: z.uuid().nullable().openapi({ description: "Where its card is; null: the channel's main timeline." }),
    messageId: z.uuid().nullable().openapi({ description: "The approval card in the chat." }),
    tool: z.string(),
    scope: z.string(),
    title: z.string().openapi({ example: "Merge PR #42 into main" }),
    detail: z.string(),
    params: z.record(z.string(), z.unknown()).openapi({ description: "Exactly what will run if approved." }),
    status: z.enum(["pending", "approved", "refused", "expired", "canceled"]),
    expiresAt: z.string(),
    createdAt: z.string(),
    decidedByUserId: z.string().nullable(),
    decidedForUserId: z.string().nullable().openapi({
      description: 'Decided by someone covering this person (ADR 0139): "Aprovado por Bruno, cobrindo Ana".',
    }),
    decidedAt: z.string().nullable(),
    supersededById: z.string().nullable().openapi({
      description: "Canceled because the agent asked for the same action again in a later turn: that newer request.",
    }),
    reason: z.string().nullable(),
    canDecide: z.boolean().openapi({ description: "You are the agent's owner or an admin, and it is pending." }),
    ownerUserId: z.string().nullable().openapi({ description: "The agent's owner (they and admins may decide)." }),
    executedAt: z.string().nullable().openapi({ description: "When the approved action ran." }),
    result: z
      .object({
        ok: z.boolean(),
        text: z.string(),
        notRunAfter: z.string().optional().openapi({
          description:
            "Not run: approved before this request, asked ahead of it on its card, was refused or expired (its id).",
        }),
        code: z.string().optional().openapi({
          description: "Why it failed, when the tool says (`connector.excerpt_changed`: someone changed that excerpt).",
        }),
      })
      .nullable()
      .openapi({ description: "What the action returned once it ran (raw, short)." }),
    connector: z.string().nullable().openapi({ example: "github" }),
    connectorAccount: z.string().nullable().openapi({ example: "acme" }),
    email: ApprovalEmail.nullable().openapi({
      description:
        "The email itself (From, To, Subject, text, files), for a mailbox's and a connected app's drafts and sends; null otherwise.",
    }),
    why: z
      .string()
      .nullable()
      .openapi({ description: "The agent's required reason: what it found and why this action." }),
    origin: ApprovalOrigin.nullable().openapi({
      description: "Asked while nobody was watching: by a routine, or by unattended work.",
    }),
    issue: z.object({ id: z.uuid(), number: z.number().int(), title: z.string() }).nullable(),
    trail: z
      .array(z.object({ text: z.string(), at: z.string() }))
      .optional()
      .openapi({ description: "One approval only: what the agent said at each turn before asking." }),
    approveAlways: z
      .object({ tool: z.string(), actions: z.array(z.string()), routineId: z.string().optional() })
      .nullable()
      .openapi({
        description:
          '"Aprovar sempre" is offered: approving with `always` lets the agent run this server tool (each of these wrapped actions) without asking again, with any values; with `routineId` ("Sempre nesta rotina"), that routine\'s runs only. Null: not offered.',
        example: { tool: "COMPOSIO_MULTI_EXECUTE_TOOL", actions: ["GITHUB_CREATE_AN_ISSUE_COMMENT"] },
      }),
    runAt: z.string().nullable().openapi({
      description:
        "Approved ahead (`schedule_action`): when the routine's run does it by itself, without asking again. Null: it runs once approved.",
    }),
    routineId: z.uuid().nullable().openapi({ description: "The routine whose run at `runAt` it is for." }),
    canCancel: z
      .boolean()
      .openapi({ description: "Approved ahead and not run yet, and you may withdraw it (`…/cancel`)." }),
    approvers: z
      .object({
        label: z.string().openapi({ description: "Who decides, in words.", example: "Diretoria" }),
        requestedByUserId: z.string().nullable().openapi({ description: "Whose request it was." }),
        requesterDecides: z
          .boolean()
          .openapi({ description: "The requester approves by role, so they may decide it too." }),
      })
      .nullable()
      .openapi({
        description:
          "Asked with `request_approval` (ADR 0126): who decides instead of the agent's owner and admins. Null: any other approval.",
      }),
    routine: z.boolean().openapi({
      description:
        "Still waiting, and plain enough to approve along with others in one tap: a connected app's named action that is no merge, deploy, send, delete or payment and runs nothing its input says. The server alone decides it (`…/approvals/decide` with `only`).",
    }),
    editableDraft: ApprovalDraft.nullable().openapi({
      description:
        "What you may edit before approving: an outbound message's words, with their whole current values. Null: nothing, or not yours to decide.",
    }),
    preview: ApprovalPreview.nullable().optional().openapi({
      description:
        "What the call will change, read by the server when it asked: a Google Doc's text before and after (docs/adr/doug-0233-google-docs-edits.md). Null: the tool shows none.",
    }),
  })
  .openapi("Approval");

const CoverView = z.object({
  userId: z.string().openapi({ description: "Who covers me (`cover`), or whom I cover (`covering`)." }),
  mode: z.enum(COVER_MODES).openapi({ description: "`always`, or `while_out`: only while the status says out." }),
  risky: z.boolean().openapi({ description: "Merge, deploy and other high-risk actions are in." }),
  endsAt: z.string().nullable(),
  active: z.boolean().openapi({ description: "Deciding now: not past its end, and `always` or the person is out." }),
});

export const ApprovalCovers = z
  .object({ cover: CoverView.nullable(), covering: z.array(CoverView) })
  .openapi("ApprovalCovers");

export const RightHandApprovals = z
  .object({
    enabled: z.boolean(),
    newAgents: z.boolean().openapi({ description: "Creating agents other agents propose (no apps, open channels)." }),
    agentChanges: z
      .boolean()
      .openapi({ description: "Model on the same AI account, budget and open channels of an existing agent." }),
    budgetCapNanoUsd: z.number().int().openapi({ description: "Budget it may add per agent in a month." }),
    guidance: z.string(),
    pausedAt: z.string().nullable().openapi({ description: "Three decisions undone in a week stopped it." }),
    rightHand: z.object({ id: z.string(), name: z.string() }).nullable(),
    mayDecide: z.object({ newAgents: z.boolean(), agentChanges: z.boolean() }),
    caps: z.object({ decisionsPerDay: z.number(), newAgentsPerDay: z.number(), monthNanoUsd: z.number() }),
    used: z.object({ decisionsToday: z.number(), newAgentsToday: z.number(), monthNanoUsd: z.number() }),
  })
  .openapi("RightHandApprovals");

export const ApprovalRule = z
  .object({
    id: z.uuid(),
    connectionId: z
      .uuid()
      .nullable()
      .openapi({ description: "Null: a command on the agent's computer (`tool` is `command`)." }),
    server: z
      .string()
      .nullable()
      .openapi({ description: "The connection's name; null for a command.", example: "Composio" }),
    tool: z.string().openapi({ description: "The server's own tool name.", example: "COMPOSIO_MULTI_EXECUTE_TOOL" }),
    toolLabel: z.string().openapi({ description: "How the workspace labelled that tool." }),
    action: z.string().openapi({
      description: "The wrapped action (empty: the tool itself).",
      example: "GITHUB_CREATE_AN_ISSUE_COMMENT",
    }),
    createdByUserId: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("ApprovalRule");

/** A document open beside a conversation asks every few seconds; a few windows of one person, and no more. */
export const DOCS_READ_PER_PERSON = { limit: 60, windowMs: 60_000 };

const ApprovalParams = OrgParams.extend({ approvalId: z.uuid() });
const DocPictureParams = ApprovalParams.extend({ artifactId: z.uuid() });
const AgentParams = OrgParams.extend({ agentId: z.uuid() });
/** The card it was decided from, for the audit's "via" (ADR 0137 §4): ignored unless that card lists it. */
const Via = z.uuid().optional().openapi({ description: "The right hand's approvals card it was decided from." });
const Decision = z.object({ reason: z.string().max(APPROVAL_REASON_MAX).optional(), via: Via });
const Approve = Decision.extend({
  always: z.boolean().optional().openapi({
    description:
      "Also approve this kind for good (only where `approveAlways` is set, else 409 `approval.always_unavailable`).",
  }),
  edits: DraftEdits.optional().openapi({
    description:
      "Change the message before approving it: the fields `editableDraft` offers. What runs, and is hashed, is the edited call.",
  }),
});
const Refuse = Decision.extend({
  edits: z.unknown().optional().openapi({ description: "Never with a refusal: 400 `approval.edits_on_refuse`." }),
});

/**
 * Sensitive actions agents asked for (ADR 0015). Decisions resume the run; events
 * `approval.created` / `approval.decided` go to the channel and to approvers
 * over the WebSocket.
 */
export function approvalRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));

  endpoints.get(
    "/organizations/{orgId}/approvals",
    {
      summary: "Approvals you can see (admins: all; others: their agents' and their channels')",
      request: {
        params: OrgParams,
        query: z.object({
          status: z.enum(["pending", "decided"]).optional(),
          agentId: z.uuid().optional(),
          messageId: z.uuid().optional().openapi({ description: "The requests on one approval card." }),
          limit: z.coerce.number().int().min(1).max(500).optional(),
        }),
      },
      responses: { 200: json(z.object({ approvals: z.array(Approval) })), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json({ approvals: await listApprovals(db, c.get("user").id, orgId, c.req.valid("query")) }, 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/approvals/{approvalId}",
    {
      summary: "One approval",
      request: { params: ApprovalParams },
      responses: { 200: json(Approval), ...errors },
    },
    async (c) => {
      const { orgId, approvalId } = c.req.valid("param");
      return c.json(await getApproval(db, c.get("user").id, orgId, approvalId), 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/approvals/decide",
    {
      summary: 'Decide several at once (a card\'s "Aprovar tudo"): exactly these ids, the ones you may decide',
      request: {
        params: OrgParams,
        body: body(
          z.object({
            ids: z.array(z.uuid()).min(1).max(50),
            decision: z.enum(["approve", "refuse"]),
            reason: z.string().max(APPROVAL_REASON_MAX).optional(),
            via: Via,
            edits: z
              .unknown()
              .refine((v) => v === undefined, { message: "Several at once carry no edits: approve it on its own" })
              .optional()
              .openapi({ description: "Never here: a message is edited when approved on its own (400)." }),
            only: z.literal("routine").optional().openapi({
              description:
                "Decide only the ones the server calls `routine` among these ids. Every other stays waiting and comes back in `skipped`.",
            }),
          }),
        ),
      },
      responses: {
        200: json(
          z.object({
            approvals: z.array(Approval),
            skipped: z.array(z.uuid()).openapi({
              description:
                "Not decided: already decided, not found, not yours to decide, or not `routine` with `only`.",
            }),
          }),
        ),
        ...errors,
      },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const result = await decideApprovals(
        {
          db,
          pubsub: adapters.pubsub,
          memory: deps.extras?.context ? memoryJudging(deps.extras.context) : undefined,
        },
        c.get("user").id,
        orgId,
        c.req.valid("json"),
      );
      deps.wakeWorkers?.();
      return c.json(result, 200);
    },
  );

  // A separate route ensures an older server can never silently ignore the precondition.
  endpoints.post(
    "/organizations/{orgId}/approvals/{approvalId}/approve-point",
    {
      summary: "Approve a single unchanged personal pointer movement without clicking",
      request: { params: ApprovalParams, body: body(z.object({ pointVersion: PointVersion }).strict()) },
      responses: { 200: json(Approval), ...errors },
    },
    async (c) => {
      const { orgId, approvalId } = c.req.valid("param");
      const view = await decideApproval(
        { db, pubsub: adapters.pubsub, wakeWorkers: deps.wakeWorkers },
        c.get("user").id,
        orgId,
        approvalId,
        {
          decision: "approve",
          pointVersion: c.req.valid("json").pointVersion,
        },
      );
      return c.json(view, 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/approvals/{approvalId}/approve-click",
    {
      summary: "Approve a single unchanged personal button click",
      request: { params: ApprovalParams, body: body(z.object({ clickVersion: PointVersion }).strict()) },
      responses: { 200: json(Approval), ...errors },
    },
    async (c) => {
      const { orgId, approvalId } = c.req.valid("param");
      const view = await decideApproval(
        { db, pubsub: adapters.pubsub, wakeWorkers: deps.wakeWorkers },
        c.get("user").id,
        orgId,
        approvalId,
        {
          decision: "approve",
          clickVersion: c.req.valid("json").clickVersion,
        },
      );
      return c.json(view, 200);
    },
  );

  for (const decision of ["approve", "refuse"] as const) {
    app.openapi(
      createRoute({
        method: "post",
        path: `/organizations/{orgId}/approvals/{approvalId}/${decision}`,
        tags,
        security,
        summary:
          decision === "approve" ? "Approve: the run executes exactly this action" : "Refuse: the agent is told why",
        request: { params: ApprovalParams, body: body(decision === "approve" ? Approve : Refuse) },
        responses: { 200: json(Approval), ...errors },
      }),
      async (c) => {
        const { orgId, approvalId } = c.req.valid("param");
        const input: { reason?: string; always?: boolean; via?: string; edits?: unknown } = c.req.valid("json");
        const view = await decideApproval(
          {
            db,
            pubsub: adapters.pubsub,
            memory: deps.extras?.context ? memoryJudging(deps.extras.context) : undefined,
          },
          c.get("user").id,
          orgId,
          approvalId,
          {
            decision,
            reason: input.reason,
            always: decision === "approve" && input.always === true,
            via: input.via,
            // A refusal that carries edits is refused whole by the engine.
            edits: input.edits as ApprovalEdits | undefined,
          },
        );
        deps.wakeWorkers?.();
        return c.json(view, 200);
      },
    );
  }

  endpoints.post(
    "/organizations/{orgId}/approvals/{approvalId}/cancel",
    {
      summary:
        "Withdraw an action approved ahead before its time (or its request, still waiting): its routine's run won't do it",
      description:
        "Of those who see it (as on the approvals list), who may decide it and who manages its routine: 404 for anyone else. 409 `approval.not_ahead` for an action that runs once approved, `approval.not_cancelable` once it ran or ended.",
      request: { params: ApprovalParams },
      responses: { 200: json(Approval), ...errors },
    },
    async (c) => {
      const { orgId, approvalId } = c.req.valid("param");
      const view = await cancelAheadApproval({ db, pubsub: adapters.pubsub }, c.get("user").id, orgId, approvalId);
      deps.wakeWorkers?.();
      return c.json(view, 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/me/approval-cover",
    {
      summary: "Who approves for me, and whom I approve for (ADR 0139)",
      request: { params: OrgParams },
      responses: { 200: json(ApprovalCovers), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await getMyCovers(db, c.get("user").id, orgId), 200);
    },
  );

  endpoints.put(
    "/organizations/{orgId}/me/approval-cover",
    {
      summary: "Choose who approves for me",
      description:
        "One person of the workspace, never you (400 `approval_cover.self`, `approval_cover.not_member`), until `endsAt` (in the future: 400 `approval_cover.ends_past`) or null. They decide in your name what is asked of you personally, never their own requests, a mailbox's actions or access for good; merge, deploy and the like only with `risky`. They hear it in their inbox.",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            userId: z.string().min(1),
            mode: z.enum(COVER_MODES),
            risky: z.boolean(),
            endsAt: z.iso.datetime({ offset: true }).nullable(),
          }),
        ),
      },
      responses: { 200: json(ApprovalCovers), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const input = c.req.valid("json");
      return c.json(await setMyCover({ db, pubsub: adapters.pubsub }, c.get("user").id, orgId, input), 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/me/right-hand-approvals",
    {
      summary: "Whether the right hand approves for me, and within what (ADR 0139)",
      request: { params: OrgParams },
      responses: { 200: json(RightHandApprovals), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await getRightHandApprovals(db, c.get("user").id, orgId), 200);
    },
  );

  endpoints.put(
    "/organizations/{orgId}/me/right-hand-approvals",
    {
      summary: "Let the right hand approve for me",
      description:
        "It decides only cards another agent posted from your own request, of the kinds turned on, and approves or passes them to you. The budget per agent is from 0 to US$ 50 (400 `right_hand_approvals.budget`); guidance at most 2,000 characters. Turning it on ends a pause.",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            enabled: z.boolean().optional(),
            newAgents: z.boolean().optional(),
            agentChanges: z.boolean().optional(),
            budgetCapNanoUsd: z.number().int().min(0).max(RIGHT_HAND_CAPS.budgetCapMax).optional(),
            guidance: z.string().max(RIGHT_HAND_CAPS.guidanceChars).optional(),
          }),
        ),
      },
      responses: { 200: json(RightHandApprovals), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const input = c.req.valid("json");
      return c.json(await setRightHandApprovals({ db, pubsub: adapters.pubsub }, c.get("user").id, orgId, input), 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/right-hand-decisions/{decisionId}/undo",
    {
      summary: "Desfazer what the right hand approved for someone",
      description:
        "For 24 hours (409 `right_hand.undo_expired`), by the person it decided for or who manages agents: a new agent is archived, settings go back (409 `right_hand.changed_since` when they moved). Three undone in a week pause it.",
      request: { params: OrgParams.extend({ decisionId: z.uuid() }) },
      responses: { ...noContent, ...errors },
    },
    async (c) => {
      const { orgId, decisionId } = c.req.valid("param");
      await undoRightHandDecision({ db, pubsub: adapters.pubsub }, c.get("user").id, orgId, decisionId);
      return c.body(null, 204);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/approval-covers/{userId}",
    {
      summary: 'End someone\'s cover: theirs, the one you give them ("Não quero cobrir"), or any as an admin',
      description:
        "The covered person, the person covering them or who manages members (403 otherwise; 404 `approval_cover.not_found`). The covered person hears it when someone else ends it.",
      request: { params: OrgParams.extend({ userId: z.string().min(1) }) },
      responses: { ...noContent, ...errors },
    },
    async (c) => {
      const { orgId, userId } = c.req.valid("param");
      await endCover({ db, pubsub: adapters.pubsub }, c.get("user").id, orgId, userId);
      return c.body(null, 204);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/agents/{agentId}/approval-rules",
    {
      summary: 'What the agent runs without asking ("Aprovar sempre"), oldest first',
      request: { params: AgentParams },
      responses: { 200: json(z.object({ rules: z.array(ApprovalRule) })), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json({ rules: await listApprovalRules(db, c.get("user").id, orgId, agentId) }, 200);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/agents/{agentId}/approval-rules/{ruleId}",
    {
      summary: "The agent asks again for this kind (admins and the agent's owner)",
      request: { params: AgentParams.extend({ ruleId: z.uuid() }) },
      responses: { ...noContent, ...errors },
    },
    async (c) => {
      const { orgId, agentId, ruleId } = c.req.valid("param");
      await removeApprovalRule(db, c.get("user").id, orgId, agentId, ruleId);
      return c.body(null, 204);
    },
  );

  // The Google Doc an approval's `docs_edit`/`docs_undo` acts on, beside the conversation (doug-0233, step 2).
  const DocParams = OrgParams.extend({ documentId: z.string().regex(/^[A-Za-z0-9_-]{10,200}$/) });
  /** A document, or a presentation, whose list has the same shape (docs/adr/doug-0234-google-slides-edits.md). */
  const FileKind = z.enum(["document", "presentation"]).default("document");
  const docDeps = {
    wakeWorkers: deps.wakeWorkers,
    db,
    pubsub: adapters.pubsub,
    native: {
      db,
      keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
      oauthApps: connectorOAuthApps(deps.config),
      publicUrl: deps.config.PUBLIC_URL,
      http: deps.extras?.http,
    },
    composio: composioConnectorsOf(adapters.mail),
  };
  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/approvals/{approvalId}/google-doc",
      tags,
      security,
      summary: "The Google Doc this approval edits, read now, with the excerpts it changes marked",
      request: { params: ApprovalParams },
      responses: { 200: json(GoogleDocView), ...errors },
    }),
    async (c) => {
      const { orgId, approvalId } = c.req.valid("param");
      const who = { actorId: c.get("user").id, orgId, approvalId };
      return c.json(await googleDocView(docDeps, who), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/approvals/{approvalId}/google-doc/undo",
      tags,
      security,
      summary: "What undoing this Google Doc edit will change, as a card shows it",
      request: { params: ApprovalParams },
      responses: { 200: json(ApprovalPreview), ...errors },
    }),
    async (c) => {
      const { orgId, approvalId } = c.req.valid("param");
      const who = { actorId: c.get("user").id, orgId, approvalId };
      return c.json(await googleDocUndoPreview(docDeps, who), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/approvals/{approvalId}/google-doc/undo",
      tags,
      security,
      summary: "Undo this Google Doc edit (who could approve it), while what it wrote stands as it left it",
      request: { params: ApprovalParams },
      responses: { 200: json(GoogleDocView), ...errors },
    }),
    async (c) => {
      const { orgId, approvalId } = c.req.valid("param");
      const who = { actorId: c.get("user").id, orgId, approvalId };
      return c.json(await undoGoogleDocEdit(docDeps, who), 200);
    },
  );

  // The picture an edit puts in or takes out, at its card's version: shown in an <img> to who may see the approval.
  app.get("/organizations/:orgId/approvals/:approvalId/google-doc/pictures/:artifactId", async (c) => {
    const artifacts = deps.extras?.artifacts;
    const params = DocPictureParams.safeParse(c.req.param());
    if (!artifacts || !params.success) return apiError(c, 404, "not_found", "Picture not found");
    const { orgId, approvalId, artifactId } = params.data;
    const who = { actorId: c.get("user").id, orgId, approvalId };
    const picture = await googleDocPicture({ ...docDeps, artifacts }, who, artifactId);
    const etag = `"doc-pic-${approvalId}-${artifactId}"`;
    // An approval's picture never changes: it is one version of the file.
    const cacheControl = "private, max-age=31536000, immutable";
    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          "cache-control": cacheControl,
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
        },
      });
    }
    return new Response(picture.body as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": picture.contentType,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        etag,
        "cache-control": cacheControl,
      },
    });
  });

  const fileRuleQuery = z.object({
    channel: z.uuid(),
    kind: z.enum(["document", "presentation", "spreadsheets"]),
    connectionId: z.uuid().optional(),
  });
  const fileRuleView = z.object({
    enabled: z.boolean(),
    canChange: z.boolean(),
    accounts: z.array(z.object({ id: z.uuid(), label: z.string() })).optional(),
  });
  for (const method of ["get", "put"] as const) {
    app.openapi(
      createRoute({
        method,
        path: "/organizations/{orgId}/google-docs/{documentId}/edit-rule",
        tags,
        security,
        summary: "Read or set the workspace approval rule for one Google file",
        request: {
          params: DocParams,
          query: fileRuleQuery,
          ...(method === "put" ? { body: body(z.object({ enabled: z.boolean() })) } : {}),
        },
        responses: { 200: json(fileRuleView), ...errors },
      }),
      async (c) => {
        const { orgId, documentId } = c.req.valid("param");
        const { channel, kind, connectionId } = c.req.valid("query");
        const enabled =
          method === "put" ? z.object({ enabled: z.boolean() }).parse(await c.req.json()).enabled : undefined;
        return c.json(
          await googleFileEditRule(db, orgId, c.get("user").id, channel, kind, documentId, enabled, connectionId),
          200,
        );
      },
    );
  }

  // A Docs link in a conversation opens beside it, before any edit, for who has a Google Docs account to read with.
  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/google-docs",
      tags,
      security,
      summary: "Whether a Google Docs link opens beside the conversation for you",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ available: z.boolean() })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const actorId = c.get("user").id;
      await requirePermission(db, actorId, orgId, "read");
      return c.json({ available: await googleDocsForPerson(docDeps, { actorId, orgId }) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/google-docs/{documentId}",
      tags,
      security,
      summary: "A Google Doc by its link, read now through an account you may use, following the edits asked on it",
      request: {
        params: DocParams,
        query: z.object({
          tab: z.string().max(200).optional(),
          channel: z.uuid().openapi({ description: "The conversation it opens beside: only edits asked there show." }),
        }),
      },
      responses: { 200: json(GoogleDocView), ...errors, 429: errorResponse("Too many readings (`rate_limited`)") },
    }),
    async (c) => {
      const { orgId, documentId } = c.req.valid("param");
      const actorId = c.get("user").id;
      await requirePermission(db, actorId, orgId, "read");
      const allowed = await adapters.rateLimiter.consume(`google-doc:${actorId}`, DOCS_READ_PER_PERSON);
      if (!allowed.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const { tab, channel } = c.req.valid("query");
      const link = { documentId, tabId: tab?.trim() || null, channelId: channel };
      return c.json(await googleDocByLink(docDeps, { actorId, orgId }, link), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/google-docs/{documentId}/requests",
      tags,
      security,
      summary: "What was asked on a Google Doc in a conversation and what the agents did, action by action",
      request: { params: DocParams, query: z.object({ channel: z.uuid(), kind: FileKind }) },
      responses: { 200: json(GoogleDocRequests), ...errors, 429: errorResponse("Too many readings (`rate_limited`)") },
    }),
    async (c) => {
      const { orgId, documentId } = c.req.valid("param");
      const actorId = c.get("user").id;
      const allowed = await adapters.rateLimiter.consume(`google-doc:${actorId}`, DOCS_READ_PER_PERSON);
      if (!allowed.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const { channel, kind } = c.req.valid("query");
      const list = kind === "presentation" ? googleSlideRequests : googleDocRequests;
      return c.json(await list(docDeps, { actorId, orgId }, { documentId, channelId: channel }), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/google-docs/{documentId}/requests/withdraw",
      tags,
      security,
      summary:
        "Put back some actions of a Google Doc edit (who could approve it), the others and people's words staying",
      request: {
        params: DocParams,
        body: body(
          z.object({
            channel: z.uuid(),
            kind: FileKind,
            editId: z.uuid(),
            actions: z.array(z.number().int().min(0)).min(1).max(200),
          }),
        ),
      },
      responses: { 200: json(GoogleDocRequests), ...errors },
    }),
    async (c) => {
      const { orgId, documentId } = c.req.valid("param");
      const { channel, kind, editId, actions } = c.req.valid("json");
      const who = { actorId: c.get("user").id, orgId };
      const place = { documentId, channelId: channel };
      const withdraw = kind === "presentation" ? withdrawGoogleSlideActions : withdrawGoogleDocActions;
      return c.json(await withdraw(docDeps, who, place, { editId, actions }), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/google-docs/{documentId}/requests/redo",
      tags,
      security,
      summary: "Ask the original agent for one replacement of the current excerpt",
      request: {
        params: DocParams,
        body: body(
          z.object({
            channel: z.uuid(),
            kind: FileKind,
            editId: z.uuid(),
            actionIndex: z.number().int().min(0),
            note: z.string().trim().min(1).max(2000),
          }),
        ),
      },
      responses: { 200: json(z.object({ messageId: z.uuid() })), ...errors },
    }),
    async (c) => {
      const { orgId, documentId } = c.req.valid("param");
      const { channel, kind, ...input } = c.req.valid("json");
      const redo = kind === "presentation" ? redoGoogleSlideAction : redoGoogleDocAction;
      return c.json(
        await redo(docDeps, { orgId, actorId: c.get("user").id }, { documentId, channelId: channel }, input),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/google-docs/{documentId}/passages",
      tags,
      security,
      summary: "Fresh Google Doc text and positions for matching a selection on the device",
      request: { params: DocParams, query: z.object({ channel: z.uuid() }) },
      responses: {
        200: json(
          z.object({
            connectionId: z.uuid(),
            revisionId: z.string(),
            agents: z.array(z.object({ id: z.uuid(), name: z.string() })),
            tabs: z.array(
              z.object({
                id: z.string().nullable(),
                title: z.string(),
                blocks: z.array(z.object({ start: z.number(), text: z.string() })),
              }),
            ),
          }),
        ),
        ...errors,
        429: errorResponse("Too many readings"),
      },
    }),
    async (c) => {
      const { orgId, documentId } = c.req.valid("param");
      const actorId = c.get("user").id;
      const allowed = await adapters.rateLimiter.consume(`google-doc:${actorId}`, DOCS_READ_PER_PERSON);
      if (!allowed.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      c.header("Cache-Control", "private, no-store");
      return c.json(
        await googleDocPassages(docDeps, { orgId, actorId }, { documentId, channelId: c.req.valid("query").channel }),
        200,
      );
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/google-docs/{documentId}/passages",
      tags,
      security,
      summary: "Ask an agent in this conversation to edit one selected passage",
      request: {
        params: DocParams,
        body: body(
          z.object({
            channel: z.uuid(),
            connectionId: z.uuid(),
            agentId: z.uuid(),
            revisionId: z.string().min(1).max(500),
            tabId: z.string().max(200).nullable(),
            start: z.number().int().positive(),
            end: z.number().int().positive(),
            note: z.string().trim().min(1).max(2000),
          }),
        ),
      },
      responses: { 200: json(z.object({ messageId: z.uuid() })), ...errors },
    }),
    async (c) => {
      const { orgId, documentId } = c.req.valid("param");
      const { channel, ...input } = c.req.valid("json");
      return c.json(
        await askGoogleDocPassage(
          docDeps,
          { orgId, actorId: c.get("user").id },
          { documentId, channelId: channel },
          input,
        ),
        200,
      );
    },
  );
  return app;
}
