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
import { z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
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

const tags = ["Approvals"];

/** Where an approval asked while nobody watched comes from (ADR 0053 §8): a routine, or unattended work. */
export const ApprovalOrigin = z.union([
  z.object({ kind: z.literal("routine"), routineId: scalar.text, routineName: scalar.text }),
  z.object({ kind: z.literal("unattended") }),
]);

/** The email a mail approval writes, as its card shows it. */
export const ApprovalEmail = z
  .object({
    verb: z.enum(["draft", "send", "reply", "forward"]),
    mailbox: z.string().openapi({ example: "support@acme.com" }),
    provider: z.string().nullable().openapi({ example: "iCloud" }),
    from: scalar.text,
    to: z.array(scalar.text),
    cc: z.array(scalar.text),
    bcc: z.array(scalar.text),
    attachments: z.array(scalar.text).optional(),
    files: z
      .array(
        z.object({
          name: described.text("Empty: nothing says it."),
          contentType: scalar.nullableText,
          bytes: scalar.nullableNumber,
          artifactId: described.nullableText("The Drive file it is, when it is one."),
        }),
      )
      .optional(),
    replyTo: z.array(scalar.text).optional(),
    scheduledAt: described.optionalText("When it would be sent, as the call says it."),
    subject: scalar.text,
    body: described.text("The text, cut after 1500 characters."),
    original: z
      .object({ subject: scalar.text, from: scalar.nullableText })
      .nullable()
      .openapi({ description: "The message it answers or forwards." }),
  })
  .openapi("ApprovalEmail");

/** What its approver may edit before approving (docs/adr/doug-0131-editable-approval-drafts.md). */
export const ApprovalDraft = z
  .object({
    subject: z
      .object({ value: scalar.text, maxLength: scalar.integer, required: scalar.boolean })
      .nullable()
      .openapi({ description: "Null: this call's subject can't change (a reply keeps its thread's)." }),
    body: z.object({ value: scalar.text, maxLength: scalar.integer, required: scalar.boolean }),
    bcc: z.object({ value: z.array(scalar.text), max: scalar.integer }).nullable(),
    from: z
      .object({ value: scalar.text, options: z.array(scalar.text) })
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

const PreviewText = z.object({ lead: scalar.text, text: scalar.text, tail: scalar.text });

const PreviewChange = z.object({
  kind: z.enum(["replace", "insert", "delete", "format", "restore"]),
  before: PreviewText,
  after: PreviewText,
  image: z
    .object({
      artifactId: scalar.uuid,
      version: scalar.integer,
      name: scalar.text,
      width: scalar.number,
      height: scalar.number,
    })
    .optional()
    .openapi({ description: "The Drive picture it puts in or takes out; its size on the page, in points." }),
  slide: z
    .object({
      number: scalar.integer,
      pageId: scalar.optionalText,
      picture: z
        .object({
          png: scalar.text,
          corners: z.array(z.tuple([scalar.number, scalar.number])),
        })
        .optional(),
      what: z.enum(["text", "slide_added", "slide_removed", "slide_moved", "item_added", "item_removed", "look"]),
      role: scalar.nullableText,
      links: z.array(scalar.text).optional(),
      seen: scalar.optionalText,
    })
    .optional()
    .openapi({ description: "Where on a Google Slides presentation, and what kind of thing changes there." }),
  format: z
    .object({
      bold: scalar.optionalBoolean,
      italic: scalar.optionalBoolean,
      heading: scalar.optionalText,
      bullets: scalar.optionalBoolean,
      alignment: scalar.optionalText,
      spaceBefore: z.number().nullable().optional(),
      spaceAfter: z.number().nullable().optional(),
    })
    .optional(),
});

/** What a call will change, as its card shows it before anyone decides (docs/adr/doug-0233-google-docs-edits.md). */
const ApprovalPreview = z
  .object({
    target: z.object({
      kind: described.text("What it acts on: `google_doc` or `google_slides`."),
      title: scalar.text,
      url: scalar.nullableText,
      account: described.nullableText("The account it goes through (a Google email)."),
    }),
    changes: z.array(PreviewChange),
  })
  .openapi("ApprovalPreview");

const GoogleDocSegment = z.object({
  text: scalar.text,
  bold: z.literal(true).optional(),
  italic: z.literal(true).optional(),
  mark: z.enum(["pending", "changed", "removed"]).optional(),
  by: described.optionalText("Whose edit marks it, by the agent's name."),
  image: z
    .object({
      approvalId: scalar.uuid,
      artifactId: scalar.uuid,
      name: scalar.text,
      width: scalar.number,
      height: scalar.number,
    })
    .optional()
    .openapi({ description: "The Drive picture that stands or will stand here; its size on the page, in points." }),
});

/** A Google Doc as the panel beside the conversation shows it (docs/adr/doug-0233-google-docs-edits.md, step 2). */
const GoogleDocView = z
  .object({
    approvalId: described.nullableUuid("The edit it shows. Null: opened by its link, no edit on it."),
    documentId: scalar.text,
    tabId: scalar.nullableText,
    title: scalar.text,
    url: scalar.text,
    account: scalar.nullableText,
    revisionId: scalar.text,
    state: z
      .enum(["open", "pending", "applied", "changed_since", "undone", "stale", "not_written", "closed"])
      .openapi({ description: "`stale`/`not_written`: someone changed the very excerpt the edit would change." }),
    editId: scalar.nullableText,
    canUndo: scalar.boolean,
    paragraphs: z.array(
      z.object({ heading: scalar.nullableText, bullet: scalar.boolean, segments: z.array(GoogleDocSegment) }),
    ),
    marks: scalar.integer,
    truncated: scalar.boolean,
    readAt: scalar.text,
  })
  .openapi("GoogleDocView");

/** "Alterações": what was asked on a Google Doc in a conversation, action by action (doug-0233, decision 13). */
const GoogleDocRequests = z
  .object({
    documentId: scalar.text,
    requests: z.array(
      z.object({
        id: scalar.text,
        asked: z
          .object({ messageId: scalar.uuid, text: scalar.text, by: scalar.nullableText })
          .nullable()
          .openapi({ description: "The message that started it, when a person wrote it in this conversation." }),
        why: scalar.nullableText,
        agent: z.object({ id: scalar.uuid, name: scalar.text }).nullable(),
        at: scalar.text,
        actions: z.array(
          z.object({
            id: scalar.text,
            approvalId: scalar.nullableUuid,
            editId: scalar.nullableUuid,
            index: scalar.integer,
            change: PreviewChange,
            state: z.enum(["waiting", "done", "redone", "withdrawn", "changed", "not_applied"]),
            settledAt: scalar.nullableText,
            canWithdraw: scalar.boolean,
            canRedo: scalar.boolean,
            noWayBack: described.optionalBoolean("Google can't bring back what was there."),
            redoneBy: scalar.optionalText,
            together: z
              .array(scalar.integer)
              .openapi({ description: "Other actions of the same edit that touch it: they go back with it." }),
          }),
        ),
      }),
    ),
    unread: described.boolean("The document couldn't be read now: nothing can be put back."),
  })
  .openapi("GoogleDocRequests");

const PointVersion = z.string().regex(/^[a-f0-9]{64}$/);
export const Approval = z
  .object({
    id: scalar.uuid,
    pointVersion: PointVersion.optional(),
    clickVersion: PointVersion.optional(),
    runId: described.nullableUuid("Null when a mission's executor asked (`missionId`)."),
    missionId: scalar.nullableUuid,
    agentId: scalar.uuid,
    channelId: scalar.uuid,
    threadId: described.nullableUuid("Where its card is; null: the channel's main timeline."),
    messageId: described.nullableUuid("The approval card in the chat."),
    tool: scalar.text,
    scope: scalar.text,
    title: z.string().openapi({ example: "Merge PR #42 into main" }),
    detail: scalar.text,
    params: z.record(scalar.text, z.unknown()).openapi({ description: "Exactly what will run if approved." }),
    status: z.enum(["pending", "approved", "refused", "expired", "canceled"]),
    expiresAt: scalar.text,
    createdAt: scalar.text,
    decidedByUserId: scalar.nullableText,
    decidedForUserId: described.nullableText(
      'Decided by someone covering this person (ADR 0139): "Aprovado por Bruno, cobrindo Ana".',
    ),
    decidedAt: scalar.nullableText,
    supersededById: described.nullableText(
      "Canceled because the agent asked for the same action again in a later turn: that newer request.",
    ),
    reason: scalar.nullableText,
    canDecide: described.boolean("You are the agent's owner or an admin, and it is pending."),
    ownerUserId: described.nullableText("The agent's owner (they and admins may decide)."),
    executedAt: described.nullableText("When the approved action ran."),
    result: z
      .object({
        ok: scalar.boolean,
        text: scalar.text,
        notRunAfter: described.optionalText(
          "Not run: approved before this request, asked ahead of it on its card, was refused or expired (its id).",
        ),
        code: described.optionalText(
          "Why it failed, when the tool says (`connector.excerpt_changed`: someone changed that excerpt).",
        ),
      })
      .nullable()
      .openapi({ description: "What the action returned once it ran (raw, short)." }),
    connector: z.string().nullable().openapi({ example: "github" }),
    connectorAccount: z.string().nullable().openapi({ example: "acme" }),
    email: ApprovalEmail.nullable().openapi({
      description:
        "The email itself (From, To, Subject, text, files), for a mailbox's and a connected app's drafts and sends; null otherwise.",
    }),
    why: described.nullableText("The agent's required reason: what it found and why this action."),
    origin: ApprovalOrigin.nullable().openapi({
      description: "Asked while nobody was watching: by a routine, or by unattended work.",
    }),
    issue: z.object({ id: scalar.uuid, number: scalar.integer, title: scalar.text }).nullable(),
    trail: z
      .array(z.object({ text: scalar.text, at: scalar.text }))
      .optional()
      .openapi({ description: "One approval only: what the agent said at each turn before asking." }),
    approveAlways: z
      .object({ tool: scalar.text, actions: z.array(scalar.text), routineId: scalar.optionalText })
      .nullable()
      .openapi({
        description:
          '"Aprovar sempre" is offered: approving with `always` lets the agent run this server tool (each of these wrapped actions) without asking again, with any values; with `routineId` ("Sempre nesta rotina"), that routine\'s runs only. Null: not offered.',
        example: { tool: "COMPOSIO_MULTI_EXECUTE_TOOL", actions: ["GITHUB_CREATE_AN_ISSUE_COMMENT"] },
      }),
    runAt: described.nullableText(
      "Approved ahead (`schedule_action`): when the routine's run does it by itself, without asking again. Null: it runs once approved.",
    ),
    routineId: described.nullableUuid("The routine whose run at `runAt` it is for."),
    canCancel: described.boolean("Approved ahead and not run yet, and you may withdraw it (`…/cancel`)."),
    approvers: z
      .object({
        label: z.string().openapi({ description: "Who decides, in words.", example: "Diretoria" }),
        requestedByUserId: described.nullableText("Whose request it was."),
        requesterDecides: described.boolean("The requester approves by role, so they may decide it too."),
      })
      .nullable()
      .openapi({
        description:
          "Asked with `request_approval` (ADR 0126): who decides instead of the agent's owner and admins. Null: any other approval.",
      }),
    routine: described.boolean(
      "Still waiting, and plain enough to approve along with others in one tap: a connected app's named action that is no merge, deploy, send, delete or payment and runs nothing its input says. The server alone decides it (`…/approvals/decide` with `only`).",
    ),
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
  userId: described.text("Who covers me (`cover`), or whom I cover (`covering`)."),
  mode: z.enum(COVER_MODES).openapi({ description: "`always`, or `while_out`: only while the status says out." }),
  risky: described.boolean("Merge, deploy and other high-risk actions are in."),
  endsAt: scalar.nullableText,
  active: described.boolean("Deciding now: not past its end, and `always` or the person is out."),
});

export const ApprovalCovers = z
  .object({ cover: CoverView.nullable(), covering: z.array(CoverView) })
  .openapi("ApprovalCovers");

export const RightHandApprovals = z
  .object({
    enabled: scalar.boolean,
    newAgents: described.boolean("Creating agents other agents propose (no apps, open channels)."),
    agentChanges: described.boolean("Model on the same AI account, budget and open channels of an existing agent."),
    budgetCapNanoUsd: described.integer("Budget it may add per agent in a month."),
    guidance: scalar.text,
    pausedAt: described.nullableText("Three decisions undone in a week stopped it."),
    rightHand: z.object({ id: scalar.text, name: scalar.text }).nullable(),
    mayDecide: z.object({ newAgents: scalar.boolean, agentChanges: scalar.boolean }),
    caps: z.object({ decisionsPerDay: scalar.number, newAgentsPerDay: scalar.number, monthNanoUsd: scalar.number }),
    used: z.object({ decisionsToday: scalar.number, newAgentsToday: scalar.number, monthNanoUsd: scalar.number }),
  })
  .openapi("RightHandApprovals");

export const ApprovalRule = z
  .object({
    id: scalar.uuid,
    connectionId: described.nullableUuid("Null: a command on the agent's computer (`tool` is `command`)."),
    server: z
      .string()
      .nullable()
      .openapi({ description: "The connection's name; null for a command.", example: "Composio" }),
    tool: z.string().openapi({ description: "The server's own tool name.", example: "COMPOSIO_MULTI_EXECUTE_TOOL" }),
    toolLabel: described.text("How the workspace labelled that tool."),
    action: z.string().openapi({
      description: "The wrapped action (empty: the tool itself).",
      example: "GITHUB_CREATE_AN_ISSUE_COMMENT",
    }),
    createdByUserId: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("ApprovalRule");

/** A document open beside a conversation asks every few seconds; a few windows of one person, and no more. */
export const DOCS_READ_PER_PERSON = { limit: 60, windowMs: 60_000 };

const ApprovalParams = OrgParams.extend({ approvalId: scalar.uuid });
const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
/** The card it was decided from, for the audit's "via" (ADR 0137 §4): ignored unless that card lists it. */
const Via = described.optionalUuid("The right hand's approvals card it was decided from.");
const Decision = z.object({ reason: z.string().max(APPROVAL_REASON_MAX).optional(), via: Via });
const Approve = Decision.extend({
  always: described.optionalBoolean(
    "Also approve this kind for good (only where `approveAlways` is set, else 409 `approval.always_unavailable`).",
  ),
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
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/approvals",
    {
      summary: "Approvals you can see (admins: all; others: their agents' and their channels')",
      query: z.object({
        status: z.enum(["pending", "decided"]).optional(),
        agentId: scalar.optionalUuid,
        messageId: described.optionalUuid("The requests on one approval card."),
        limit: z.coerce.number().int().min(1).max(500).optional(),
      }),
      responses: returns.object({ approvals: z.array(Approval) }),
    },
    async (c, { orgId }, userId) =>
      c.json({ approvals: await listApprovals(db, userId, orgId, c.req.valid("query")) }, 200),
  );

  workspace.get(
    "/approvals/{approvalId}",
    {
      summary: "One approval",
      params: ApprovalParams,
      responses: returns.ok(Approval),
    },
    async (c, { orgId, approvalId }, userId) => c.json(await getApproval(db, userId, orgId, approvalId), 200),
  );

  workspace.post(
    "/approvals/decide",
    {
      summary: 'Decide several at once (a card\'s "Aprovar tudo"): exactly these ids, the ones you may decide',
      body: objectBody({
        ids: z.array(scalar.uuid).min(1).max(50),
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
      responses: returns.object({
        approvals: z.array(Approval),
        skipped: z.array(scalar.uuid).openapi({
          description: "Not decided: already decided, not found, not yours to decide, or not `routine` with `only`.",
        }),
      }),
    },
    async (c, { orgId }, userId) => {
      const result = await decideApprovals(
        {
          db,
          pubsub: adapters.pubsub,
          memory: deps.extras?.context ? memoryJudging(deps.extras.context) : undefined,
        },
        userId,
        orgId,
        c.req.valid("json"),
      );
      deps.wakeWorkers?.();
      return c.json(result, 200);
    },
  );

  // A separate route ensures an older server can never silently ignore the precondition.
  workspace.post(
    "/approvals/{approvalId}/approve-point",
    {
      summary: "Approve a single unchanged personal pointer movement without clicking",
      params: ApprovalParams,
      body: body(z.object({ pointVersion: PointVersion }).strict()),
      responses: returns.ok(Approval),
    },
    async (c, { orgId, approvalId }, userId) => {
      const view = await decideApproval(
        { db, pubsub: adapters.pubsub, wakeWorkers: deps.wakeWorkers },
        userId,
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

  workspace.post(
    "/approvals/{approvalId}/approve-click",
    {
      summary: "Approve a single unchanged personal button click",
      params: ApprovalParams,
      body: body(z.object({ clickVersion: PointVersion }).strict()),
      responses: returns.ok(Approval),
    },
    async (c, { orgId, approvalId }, userId) => {
      const view = await decideApproval(
        { db, pubsub: adapters.pubsub, wakeWorkers: deps.wakeWorkers },
        userId,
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
    workspace.post(
      `/approvals/{approvalId}/${decision}`,
      {
        summary:
          decision === "approve" ? "Approve: the run executes exactly this action" : "Refuse: the agent is told why",
        params: ApprovalParams,
        body: body(decision === "approve" ? Approve : Refuse),
        responses: returns.ok(Approval),
      },
      async (c, { orgId, approvalId }, actorId) => {
        const input: { reason?: string; always?: boolean; via?: string; edits?: unknown } = c.req.valid("json");
        const view = await decideApproval(
          {
            db,
            pubsub: adapters.pubsub,
            memory: deps.extras?.context ? memoryJudging(deps.extras.context) : undefined,
          },
          actorId,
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

  workspace.post(
    "/approvals/{approvalId}/cancel",
    {
      summary:
        "Withdraw an action approved ahead before its time (or its request, still waiting): its routine's run won't do it",
      description:
        "Of those who see it (as on the approvals list), who may decide it and who manages its routine: 404 for anyone else. 409 `approval.not_ahead` for an action that runs once approved, `approval.not_cancelable` once it ran or ended.",
      params: ApprovalParams,
      responses: returns.ok(Approval),
    },
    async (c, { orgId, approvalId }, userId) => {
      const view = await cancelAheadApproval({ db, pubsub: adapters.pubsub }, userId, orgId, approvalId);
      deps.wakeWorkers?.();
      return c.json(view, 200);
    },
  );

  workspace.get(
    "/me/approval-cover",
    {
      summary: "Who approves for me, and whom I approve for (ADR 0139)",
      responses: returns.ok(ApprovalCovers),
    },
    async (c, { orgId }, userId) => c.json(await getMyCovers(db, userId, orgId), 200),
  );

  workspace.put(
    "/me/approval-cover",
    {
      summary: "Choose who approves for me",
      description:
        "One person of the workspace, never you (400 `approval_cover.self`, `approval_cover.not_member`), until `endsAt` (in the future: 400 `approval_cover.ends_past`) or null. They decide in your name what is asked of you personally, never their own requests, a mailbox's actions or access for good; merge, deploy and the like only with `risky`. They hear it in their inbox.",
      body: objectBody({
        userId: z.string().min(1),
        mode: z.enum(COVER_MODES),
        risky: scalar.boolean,
        endsAt: z.iso.datetime({ offset: true }).nullable(),
      }),
      responses: returns.ok(ApprovalCovers),
    },
    async (c, { orgId }, userId) => {
      const input = c.req.valid("json");
      return c.json(await setMyCover({ db, pubsub: adapters.pubsub }, userId, orgId, input), 200);
    },
  );

  workspace.get(
    "/me/right-hand-approvals",
    {
      summary: "Whether the right hand approves for me, and within what (ADR 0139)",
      responses: returns.ok(RightHandApprovals),
    },
    async (c, { orgId }, userId) => c.json(await getRightHandApprovals(db, userId, orgId), 200),
  );

  workspace.put(
    "/me/right-hand-approvals",
    {
      summary: "Let the right hand approve for me",
      description:
        "It decides only cards another agent posted from your own request, of the kinds turned on, and approves or passes them to you. The budget per agent is from 0 to US$ 50 (400 `right_hand_approvals.budget`); guidance at most 2,000 characters. Turning it on ends a pause.",
      body: objectBody({
        enabled: scalar.optionalBoolean,
        newAgents: scalar.optionalBoolean,
        agentChanges: scalar.optionalBoolean,
        budgetCapNanoUsd: z.number().int().min(0).max(RIGHT_HAND_CAPS.budgetCapMax).optional(),
        guidance: z.string().max(RIGHT_HAND_CAPS.guidanceChars).optional(),
      }),
      responses: returns.ok(RightHandApprovals),
    },
    async (c, { orgId }, userId) => {
      const input = c.req.valid("json");
      return c.json(await setRightHandApprovals({ db, pubsub: adapters.pubsub }, userId, orgId, input), 200);
    },
  );

  workspace.post(
    "/right-hand-decisions/{decisionId}/undo",
    {
      summary: "Desfazer what the right hand approved for someone",
      description:
        "For 24 hours (409 `right_hand.undo_expired`), by the person it decided for or who manages agents: a new agent is archived, settings go back (409 `right_hand.changed_since` when they moved). Three undone in a week pause it.",
      params: OrgParams.extend({ decisionId: scalar.uuid }),
      responses: returns.done,
    },
    async (c, { orgId, decisionId }, userId) => {
      await undoRightHandDecision({ db, pubsub: adapters.pubsub }, userId, orgId, decisionId);
      return c.body(null, 204);
    },
  );

  workspace.delete(
    "/approval-covers/{userId}",
    {
      summary: 'End someone\'s cover: theirs, the one you give them ("Não quero cobrir"), or any as an admin',
      description:
        "The covered person, the person covering them or who manages members (403 otherwise; 404 `approval_cover.not_found`). The covered person hears it when someone else ends it.",
      params: OrgParams.extend({ userId: z.string().min(1) }),
      responses: returns.done,
    },
    async (c, { orgId, userId }, viewerId) => {
      await endCover({ db, pubsub: adapters.pubsub }, viewerId, orgId, userId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/agents/{agentId}/approval-rules",
    {
      summary: 'What the agent runs without asking ("Aprovar sempre"), oldest first',
      params: AgentParams,
      responses: returns.object({ rules: z.array(ApprovalRule) }),
    },
    async (c, { orgId, agentId }, userId) =>
      c.json({ rules: await listApprovalRules(db, userId, orgId, agentId) }, 200),
  );

  workspace.delete(
    "/agents/{agentId}/approval-rules/{ruleId}",
    {
      summary: "The agent asks again for this kind (admins and the agent's owner)",
      params: AgentParams.extend({ ruleId: scalar.uuid }),
      responses: returns.done,
    },
    async (c, { orgId, agentId, ruleId }, userId) => {
      await removeApprovalRule(db, userId, orgId, agentId, ruleId);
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
  workspace.get(
    "/approvals/{approvalId}/google-doc",
    {
      summary: "The Google Doc this approval edits, read now, with the excerpts it changes marked",
      params: ApprovalParams,
      responses: returns.ok(GoogleDocView),
    },
    async (c, { orgId, approvalId }, actorId) => {
      const who = { actorId, orgId, approvalId };
      return c.json(await googleDocView(docDeps, who), 200);
    },
  );

  workspace.get(
    "/approvals/{approvalId}/google-doc/undo",
    {
      summary: "What undoing this Google Doc edit will change, as a card shows it",
      params: ApprovalParams,
      responses: returns.ok(ApprovalPreview),
    },
    async (c, { orgId, approvalId }, actorId) => {
      const who = { actorId, orgId, approvalId };
      return c.json(await googleDocUndoPreview(docDeps, who), 200);
    },
  );

  workspace.post(
    "/approvals/{approvalId}/google-doc/undo",
    {
      summary: "Undo this Google Doc edit (who could approve it), while what it wrote stands as it left it",
      params: ApprovalParams,
      responses: returns.ok(GoogleDocView),
    },
    async (c, { orgId, approvalId }, actorId) => {
      const who = { actorId, orgId, approvalId };
      return c.json(await undoGoogleDocEdit(docDeps, who), 200);
    },
  );

  // The picture an edit puts in or takes out, at its card's version: shown in an <img> to who may see the approval.
  app.get("/organizations/:orgId/approvals/:approvalId/google-doc/pictures/:artifactId", async (c) => {
    const artifacts = deps.extras?.artifacts;
    const params = OrgParams.extend({ approvalId: scalar.uuid, artifactId: scalar.uuid }).safeParse(c.req.param());
    if (!artifacts || !params.success) return apiError(c, 404, "not_found", "Picture not found");
    const { orgId, approvalId, artifactId } = params.data;
    const who = { actorId: c.get("user").id, orgId, approvalId };
    const picture = await googleDocPicture({ ...docDeps, artifacts }, who, artifactId);
    return new Response(picture.body as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": picture.contentType,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        // An approval's picture never changes: it is one version of the file.
        "cache-control": "private, max-age=86400",
      },
    });
  });

  const fileRuleQuery = z.object({
    channel: scalar.uuid,
    kind: z.enum(["document", "presentation", "spreadsheets"]),
    connectionId: scalar.optionalUuid,
  });
  const fileRuleView = z.object({
    enabled: scalar.boolean,
    canChange: scalar.boolean,
    accounts: z.array(z.object({ id: scalar.uuid, label: scalar.text })).optional(),
  });
  const rulePath = "/google-docs/{documentId}/edit-rule";
  const rule = {
    summary: "Read or set the workspace approval rule for one Google file",
    params: DocParams,
    query: fileRuleQuery,
    responses: returns.ok(fileRuleView),
  };
  const editRule = (
    { orgId, documentId }: z.output<typeof DocParams>,
    actorId: string,
    { channel, kind, connectionId }: z.output<typeof fileRuleQuery>,
    enabled?: boolean,
  ) => googleFileEditRule(db, orgId, actorId, channel, kind, documentId, enabled, connectionId);
  workspace.get(rulePath, rule, async (c, params, actorId) =>
    c.json(await editRule(params, actorId, c.req.valid("query")), 200),
  );
  workspace.put(rulePath, { ...rule, body: objectBody({ enabled: scalar.boolean }) }, async (c, params, actorId) =>
    c.json(await editRule(params, actorId, c.req.valid("query"), c.req.valid("json").enabled), 200),
  );

  // A Docs link in a conversation opens beside it, before any edit, for who has a Google Docs account to read with.
  workspace.get(
    "/google-docs",
    {
      summary: "Whether a Google Docs link opens beside the conversation for you",
      responses: returns.object({ available: scalar.boolean }),
    },
    async (c, { orgId }, actorId) => {
      await requirePermission(db, actorId, orgId, "read");
      return c.json({ available: await googleDocsForPerson(docDeps, { actorId, orgId }) }, 200);
    },
  );

  workspace.get(
    "/google-docs/{documentId}",
    {
      summary: "A Google Doc by its link, read now through an account you may use, following the edits asked on it",
      params: DocParams,
      query: z.object({
        tab: z.string().max(200).optional(),
        channel: described.uuid("The conversation it opens beside: only edits asked there show."),
      }),
      responses: { 200: json(GoogleDocView), ...errors, 429: errorResponse("Too many readings (`rate_limited`)") },
    },
    async (c, { orgId, documentId }, actorId) => {
      await requirePermission(db, actorId, orgId, "read");
      const allowed = await adapters.rateLimiter.consume(`google-doc:${actorId}`, DOCS_READ_PER_PERSON);
      if (!allowed.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const { tab, channel } = c.req.valid("query");
      const link = { documentId, tabId: tab?.trim() || null, channelId: channel };
      return c.json(await googleDocByLink(docDeps, { actorId, orgId }, link), 200);
    },
  );

  workspace.get(
    "/google-docs/{documentId}/requests",
    {
      summary: "What was asked on a Google Doc in a conversation and what the agents did, action by action",
      params: DocParams,
      query: z.object({ channel: scalar.uuid, kind: FileKind }),
      responses: { 200: json(GoogleDocRequests), ...errors, 429: errorResponse("Too many readings (`rate_limited`)") },
    },
    async (c, { orgId, documentId }, actorId) => {
      const allowed = await adapters.rateLimiter.consume(`google-doc:${actorId}`, DOCS_READ_PER_PERSON);
      if (!allowed.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const { channel, kind } = c.req.valid("query");
      const list = kind === "presentation" ? googleSlideRequests : googleDocRequests;
      return c.json(await list(docDeps, { actorId, orgId }, { documentId, channelId: channel }), 200);
    },
  );

  workspace.post(
    "/google-docs/{documentId}/requests/withdraw",
    {
      summary:
        "Put back some actions of a Google Doc edit (who could approve it), the others and people's words staying",
      params: DocParams,
      body: objectBody({
        channel: scalar.uuid,
        kind: FileKind,
        editId: scalar.uuid,
        actions: z.array(z.number().int().min(0)).min(1).max(200),
      }),
      responses: returns.ok(GoogleDocRequests),
    },
    async (c, { orgId, documentId }, actorId) => {
      const { channel, kind, editId, actions } = c.req.valid("json");
      const who = { actorId, orgId };
      const place = { documentId, channelId: channel };
      const withdraw = kind === "presentation" ? withdrawGoogleSlideActions : withdrawGoogleDocActions;
      return c.json(await withdraw(docDeps, who, place, { editId, actions }), 200);
    },
  );

  workspace.post(
    "/google-docs/{documentId}/requests/redo",
    {
      summary: "Ask the original agent for one replacement of the current excerpt",
      params: DocParams,
      body: objectBody({
        channel: scalar.uuid,
        kind: FileKind,
        editId: scalar.uuid,
        actionIndex: z.number().int().min(0),
        note: z.string().trim().min(1).max(2000),
      }),
      responses: returns.object({ messageId: scalar.uuid }),
    },
    async (c, { orgId, documentId }, actorId) => {
      const { channel, kind, ...input } = c.req.valid("json");
      const redo = kind === "presentation" ? redoGoogleSlideAction : redoGoogleDocAction;
      return c.json(await redo(docDeps, { orgId, actorId }, { documentId, channelId: channel }, input), 200);
    },
  );

  workspace.get(
    "/google-docs/{documentId}/passages",
    {
      summary: "Fresh Google Doc text and positions for matching a selection on the device",
      params: DocParams,
      query: z.object({ channel: scalar.uuid }),
      responses: {
        200: json(
          z.object({
            connectionId: scalar.uuid,
            revisionId: scalar.text,
            agents: z.array(z.object({ id: scalar.uuid, name: scalar.text })),
            tabs: z.array(
              z.object({
                id: scalar.nullableText,
                title: scalar.text,
                blocks: z.array(z.object({ start: scalar.number, text: scalar.text })),
              }),
            ),
          }),
        ),
        ...errors,
        429: errorResponse("Too many readings"),
      },
    },
    async (c, { orgId, documentId }, actorId) => {
      const allowed = await adapters.rateLimiter.consume(`google-doc:${actorId}`, DOCS_READ_PER_PERSON);
      if (!allowed.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      c.header("Cache-Control", "private, no-store");
      return c.json(
        await googleDocPassages(docDeps, { orgId, actorId }, { documentId, channelId: c.req.valid("query").channel }),
        200,
      );
    },
  );
  workspace.post(
    "/google-docs/{documentId}/passages",
    {
      summary: "Ask an agent in this conversation to edit one selected passage",
      params: DocParams,
      body: objectBody({
        channel: scalar.uuid,
        connectionId: scalar.uuid,
        agentId: scalar.uuid,
        revisionId: z.string().min(1).max(500),
        tabId: z.string().max(200).nullable(),
        start: z.number().int().positive(),
        end: z.number().int().positive(),
        note: z.string().trim().min(1).max(2000),
      }),
      responses: returns.object({ messageId: scalar.uuid }),
    },
    async (c, { orgId, documentId }, actorId) => {
      const { channel, ...input } = c.req.valid("json");
      return c.json(
        await askGoogleDocPassage(docDeps, { orgId, actorId }, { documentId, channelId: channel }, input),
        200,
      );
    },
  );
  return app;
}
