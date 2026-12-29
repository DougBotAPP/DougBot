import {
  type ApprovalPortal,
  ApprovalPortalError,
  createFfmpegVideoCopies,
  PORTAL_CARD_STATES,
  PORTAL_CLIENT_COLORS,
  PORTAL_LABEL_COLORS,
  PORTAL_LIST_KINDS,
  PORTAL_STATUSES,
  PORTAL_TYPES,
  type PortalCard,
} from "@dougbot/adapters";
import {
  AFTER_APPROVE,
  approveForClient,
  can,
  cancelPortalTask,
  cardReviews,
  cardWorkflowsForOrg,
  clearCardManualWorkflowOnSend,
  fileRefOf,
  getPortalClient,
  listPortalCardEvents,
  listPortalClients,
  type Membership,
  makeClientLink,
  makePortalBoard,
  memberPortalPicture,
  movePortalCardStage,
  myPortalWork,
  NotFoundError,
  PORTAL_APPROVAL_CHANNELS,
  PORTAL_BOARD_MODES,
  PORTAL_CARD_EVENT_KINDS,
  PORTAL_COLUMNS,
  PORTAL_MADE_AS,
  PORTAL_POLICIES,
  PORTAL_SEND_FILES,
  PORTAL_WHEN,
  PORTAL_WORKFLOW_NOTE_MAX,
  personPortalReader,
  portalAgentWork,
  portalAuthorOf,
  portalBoard,
  portalBrandSettings,
  portalCardThread,
  portalClientLogoFile,
  portalClientNaming,
  portalClientSettingsOf,
  portalEmbeddedOf,
  portalItemThumbnail,
  portalLogoPath,
  portalNoticeActorOf,
  portalNoticeSettingsOf,
  portalOf,
  portalOverview,
  portalPipeline,
  portalPlan,
  portalPolicyOf,
  portalPostPictures,
  portalPublicUrl,
  portalQueueOf,
  portalTaskRefs,
  portalToSchedule,
  realDay,
  recordAudit,
  recordPortalCardEvent,
  removePortalClient,
  removePortalClientLogo,
  requireChangePermission,
  requirePermission,
  revokeClientLink,
  safeDeleteCard,
  savePortalBrand,
  sendForApproval,
  setAfterApprove,
  setPortalClientHidden,
  setPortalClientLogo,
  setPortalClientMode,
  setPortalClientName,
  setPortalClientPolicy,
  setPortalNoticeNumber,
  startPortalAgent,
  syncPortalTaskForItem,
  syncPortalTasks,
  syncPortalWorkflowOnCardPatch,
  TEAM_APPROVAL_NOTE,
  teamNoteFile,
  teamPostHistory,
  USER_LOCALES,
  upsertPortalClient,
  ValidationError,
  verifyDonePortalJob,
  withoutFinance,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiError, errorResponse } from "../../http/errors";
import { imageFile } from "../../http/image-file";
import { contentDisposition } from "../portal-public";
import {
  type AppDeps,
  type AppEnv,
  body,
  described,
  errors,
  isUuid,
  json,
  noContent,
  OrgParams,
  objectBody,
  organizationRoutes,
  requireSession,
  returns,
  scalar,
} from "./context";

const tags = ["Approval portal"];

/** Sends one person may start: a batch of posts fits, a loop doesn't. */
export const PORTAL_SENDS_PER_PERSON = { limit: 30, windowMs: 60_000 };

const PortalPolicySchema = z.enum(PORTAL_POLICIES);
const ApprovalChannelSchema = z.enum(PORTAL_APPROVAL_CHANNELS);
const CardEventKindSchema = z.enum(PORTAL_CARD_EVENT_KINDS);

const Missing = z.enum(["cover", "caption", "editor", "date"]);
/** A client of the installation's own portal, with its contacts and the address of its link (`docs/adr/doug-0031`). */
const PortalClient = z
  .object({
    id: scalar.text,
    client: scalar.text,
    name: scalar.text,
    contacts: z.array(
      z.object({ id: scalar.text, name: scalar.text, email: scalar.nullableText, whatsapp: scalar.nullableText }),
    ),
    color: z.enum(PORTAL_CLIENT_COLORS).nullable(),
    /** The language its notices are written in; null: the workspace owner's own. */
    locale: scalar.nullableText,
    portalPolicy: PortalPolicySchema.optional(),
    link: described.nullableText("The client's page's own address; null while revoked."),
    revoked: scalar.boolean,
    visitedAt: described.nullableText(
      "When the client last opened its newest link (within five minutes); null: never.",
    ),
    createdAt: scalar.text,
  })
  .openapi("PortalClient");
const ClientId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
/**
 * A board's id as either portal mints it: the bridge's (`c-…`, `l-…`, `e-…`, `m-…`, ADR 9001) or the installation's
 * own portal's, a UUID (`createEmbeddedApprovalPortal`, docs/adr/doug-0031-embedded-approval-portal.md). Accepting
 * only the bridge's shape refused every move, add and edit on a server's own portal.
 */
const portalId = (prefix: string) =>
  z
    .string()
    .regex(
      new RegExp(`^(?:${prefix}-[0-9a-f]{6,32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`, "i"),
    );
const CardId = portalId("c");
const ItemId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/);
const Counts = z.object({
  todo: scalar.integer,
  doing: scalar.integer,
  approval: scalar.integer,
  adjusting: scalar.integer,
  approved: scalar.integer,
  scheduled: scalar.integer,
  posted: scalar.integer,
});
const Item = z
  .object({
    client: scalar.text,
    id: scalar.text,
    title: described.text("Outside text: typed at the portal."),
    type: z.enum(PORTAL_TYPES),
    status: z.enum(PORTAL_STATUSES),
    scheduledFor: scalar.nullableText,
    publishedAt: scalar.nullableText,
    createdAt: scalar.nullableText,
    updatedAt: scalar.nullableText,
    editor: scalar.nullableText,
    caption: scalar.text,
    files: scalar.integer,
    video: scalar.boolean,
    version: scalar.integer,
    missing: z.array(Missing),
    released: described.boolean(
      "Approved and already released for scheduling: `scheduled` within minutes, never released twice.",
    ),
    lastNote: z.object({ at: scalar.nullableText, by: scalar.nullableText, text: scalar.text }).nullable(),
    postUrl: scalar.nullableText,
    link: scalar.text,
  })
  .openapi("PortalItem");
const PostNote = z
  .object({
    id: scalar.text,
    version: scalar.integer,
    kind: z.enum(["approve", "adjust"]).nullable(),
    by: scalar.nullableText,
    at: scalar.text,
    atSeconds: scalar.nullableNumber,
    page: scalar.nullableInteger,
    x: scalar.nullableNumber,
    y: scalar.nullableNumber,
    text: described.text("Outside text: the client's words, a voice note's transcription included."),
    voice: z
      .object({
        seconds: scalar.number,
        wave: z.array(scalar.number),
        transcription: z.enum(["pending", "done", "failed"]),
      })
      .nullable(),
    attachments: z.array(
      z.object({ id: scalar.text, name: scalar.text, contentType: scalar.text, size: scalar.number }),
    ),
    links: z.array(scalar.text),
  })
  .openapi("PortalPostNote");
const PostEvent = z
  .object({
    id: scalar.text,
    kind: z.enum(["sent", "seen", "adjust_requested", "new_version", "approved", "scheduled", "published"]),
    version: scalar.integer,
    by: scalar.nullableText,
    text: scalar.nullableText,
    auto: described.boolean("A change the client marked and never sent, sent by itself."),
    at: scalar.text,
  })
  .openapi("PortalPostEvent");
const CardFile = z.object({ id: scalar.uuid, name: z.string().max(200) });
const Card = z
  .object({
    id: scalar.text,
    client: scalar.text,
    title: scalar.text,
    type: z.enum(PORTAL_TYPES),
    state: z.enum(PORTAL_CARD_STATES),
    caption: scalar.text,
    date: scalar.nullableText,
    editor: scalar.nullableText,
    owner: scalar.nullableText,
    note: scalar.text,
    files: z.array(z.object({ id: scalar.text, name: scalar.text })),
    produceOn: described.nullableText(
      "The day whoever is on it makes it (YYYY-MM-DD). Not `date`, the day the post goes out.",
    ),
    list: scalar.nullableText,
    order: scalar.number,
    description: scalar.text,
    labels: z.array(scalar.text),
    members: z.array(scalar.text).openapi({ description: "Workspace members on it (user ids)." }),
    checklist: z.array(z.object({ id: scalar.text, text: scalar.text, done: scalar.boolean })),
    comments: z.array(z.object({ id: scalar.text, by: scalar.text, text: scalar.text, at: scalar.number })),
    item: described.nullableText("The portal's post this card became, once sent."),
    task: described.nullableText("The workspace task that stands for it (its id)."),
    done: described.boolean("Finished without going through the portal: history, nothing to make."),
    material: described.boolean("In a list of the client's materials: kept for reference, no work."),
    finance: described.boolean("In a list of the client's finance: administrators alone ever read it (ADR 9001 §21)."),
    createdAt: scalar.number,
    updatedAt: scalar.number,
  })
  .openapi("PortalCard");
const CardReview = z
  .object({
    status: z.enum(["in_review", "changes", "approved"]).openapi({
      description:
        "`in_review`: the team still has to decide; `changes`: the team asked for some; `approved`: ready to go up.",
    }),
    reviewId: described.text("The review to open: the one still waiting, else the newest approved."),
    approved: scalar.integer,
    total: scalar.integer,
    files: z
      .array(
        z.object({
          id: scalar.text,
          name: scalar.text,
          status: z.enum(["in_review", "changes", "approved"]),
          reviewId: scalar.text,
        }),
      )
      .optional()
      .openapi({
        description:
          "The current version's files of each of the card's pieces in Review, shown on the card while they are in approval.",
      }),
  })
  .nullable()
  .openapi("PortalCardReview", {
    description:
      "What the team decided in Review of a card not sent yet (ADR 9001, addendum 2026-11-18); null: nothing in Review.",
  });
const CardWorkflowFields = {
  approvalChannel: ApprovalChannelSchema.nullable().optional(),
  approvalNote: z.string().nullable().optional(),
  approvedBy: z.string().nullable().optional(),
  approvedByName: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  deliveredBy: z.string().nullable().optional(),
  deliveredByName: z.string().nullable().optional(),
  deliveredAt: z.string().nullable().optional(),
  manualStage: scalar.optionalBoolean,
};
const BoardCard = Card.extend({
  review: CardReview,
  stage: z.enum(PORTAL_COLUMNS).optional(),
  ...CardWorkflowFields,
}).openapi("PortalBoardCard");
const PlanCard = Card.extend({
  review: CardReview,
  stage: z.enum(PORTAL_COLUMNS).openapi({
    description: "Where the post is: the card's own stage, manual workflow stage, or the portal's once sent.",
  }),
  postOn: scalar.nullableText,
  link: scalar.nullableText,
  portalVerified: scalar.optionalBoolean,
  ...CardWorkflowFields,
}).openapi("PortalPlanCard");
const CardWorkflowSchema = z
  .object({
    cardId: scalar.text,
    client: scalar.text,
    stage: z.enum(PORTAL_COLUMNS),
    approvalChannel: ApprovalChannelSchema.nullable(),
    approvalNote: scalar.nullableText,
    approvedBy: scalar.nullableText,
    approvedByName: scalar.nullableText,
    approvedAt: scalar.nullableText,
    deliveredBy: scalar.nullableText,
    deliveredByName: scalar.nullableText,
    deliveredAt: scalar.nullableText,
    updatedBy: scalar.nullableText,
    updatedAt: scalar.text,
  })
  .openapi("PortalCardWorkflow");
const CardEvent = z
  .object({
    id: scalar.text,
    cardId: scalar.text,
    client: scalar.text,
    kind: CardEventKindSchema,
    fromStage: z.enum(PORTAL_COLUMNS).nullable(),
    toStage: z.enum(PORTAL_COLUMNS).nullable(),
    channel: ApprovalChannelSchema.nullable(),
    note: scalar.nullableText,
    byUserId: scalar.nullableText,
    byName: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("PortalCardEvent");
const ListId = portalId("l");
const LabelId = portalId("e");
const ListKind = z.enum(PORTAL_LIST_KINDS).openapi({
  description:
    "`plan`: a list of the strategic schedule. `materials`: the client's materials (logins, links), no work. `finance`: the client's finance (to charge, paid), seen by administrators alone (ADR 9001 §21).",
});
/** A day that exists, `YYYY-MM-DD` (never "2027-02-30"). */
const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => realDay(v) !== null, { message: "That day doesn't exist" });
/** A schedule list's own week: its first and last day, at most a week apart. */
const Week = z
  .object({ from: Day, to: Day })
  .refine((w) => w.from <= w.to && (Date.parse(w.to) - Date.parse(w.from)) / 86_400_000 <= 6, {
    message: "A week runs forward, seven days at most",
  })
  .openapi("PortalWeek");
const List = z
  .object({ id: scalar.text, name: scalar.text, kind: ListKind, week: Week.nullable().optional() })
  .openapi("PortalList");
const Label = z
  .object({ id: scalar.text, name: scalar.text, color: z.enum(PORTAL_LABEL_COLORS) })
  .openapi("PortalLabel");
const ListName = z.string().trim().min(1).max(80);
const LabelName = z.string().trim().min(1).max(40);
const Job = z
  .object({
    id: scalar.text,
    state: z.enum(["sending", "done", "failed"]),
    client: scalar.text,
    item: scalar.nullableText,
    title: scalar.nullableText,
    missing: z.array(Missing),
    link: scalar.nullableText,
    error: scalar.nullableText,
  })
  .openapi("PortalJob");
const CardFields = {
  title: z.string().trim().min(1).max(120),
  type: z.enum(PORTAL_TYPES),
  state: z.enum(PORTAL_CARD_STATES),
  caption: z.string().max(5000),
  // Free text ("semana que vem" too), but a day written as one must exist: never "2027-02-30".
  date: z
    .string()
    .max(40)
    .nullable()
    .refine((v) => v === null || !/^\d{4}-\d{2}-\d{2}/.test(v) || realDay(v) !== null, {
      message: "That day doesn't exist",
    }),
  editor: z.string().max(40).nullable(),
  owner: z.string().max(120).nullable(),
  note: z.string().max(2000),
  files: z.array(CardFile).max(PORTAL_SEND_FILES),
  produceOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((v) => realDay(v) !== null, { message: "That day doesn't exist" })
    .nullable(),
  list: ListId.nullable(),
  order: z.number().finite(),
  description: z.string().max(20000),
  labels: z.array(LabelId).max(30),
  members: z
    .array(z.string().min(1).max(64))
    .max(30)
    .openapi({ description: "People and agents on it; the first has its task, and an agent put first starts on it." }),
  checklist: z
    .array(z.object({ id: z.string().min(1).max(40), text: z.string().max(300), done: scalar.boolean }))
    .max(60),
  done: scalar.boolean,
};
const State = z
  .object({
    stale: described.boolean("The portal isn't answering: the posts are the last good read, taken at `readAt`."),
    readAt: scalar.nullableText,
    queued: described.integer("Edits and schedules still on their way to the portal."),
  })
  .openapi("PortalState");
const off = errorResponse("This server has no approval portal");
const unavailable = errorResponse("The approval portal didn't answer");
const portalErrors = { 502: unavailable, ...errors, 404: off };

/** ffmpeg on this server, or null: a large video a person sends goes up as its post copy (`portalFileBytes`). */
const portalVideoCopies = createFfmpegVideoCopies();

/**
 * The approval portal (ADR 9001): the team's board per client and the send for a client's approval. Everything goes
 * through the server to the installation's bridge, so its token never reaches a browser. Members read; whoever may
 * give agents work (`assign_work`) changes cards and sends. 404 `portal.off` on a server with no portal.
 */
export function portalRoutes(deps: AppDeps) {
  const { db, adapters, config } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  app.use("/portal-logos/*", requireSession(deps.auth));

  /** Each card's review in Review, read in this workspace (ADR 9001, addendum 2026-11-18). */
  const reviewsOf = (orgId: string) => (cards: PortalCard[]) => cardReviews(db, orgId, cards);
  /** Each card's manual workflow state in this workspace. */
  const workflowsOf = (orgId: string) => cardWorkflowsForOrg(db, orgId);
  const portalOff = <C extends Context>(c: C) => apiError(c, 404, "portal.off", "This server has no approval portal");
  /**
   * The workspace's own portal (docs/adr/doug-0214-every-workspace-has-gestao.md): a second business on this server
   * has another, and never sees the first one's clients and posts (ADR 9001 §18).
   */
  const portalIn = (orgId: string) => portalOf(db, adapters.approvalPortal, orgId);
  const onlyItsWorkspace = async (c: Context, next: () => Promise<void>) => {
    const orgId = /\/organizations\/([^/]+)\/portal(?:\/|$)/.exec(c.req.path)?.[1];
    if (orgId && isUuid(orgId) && !(await portalIn(orgId))) return portalOff(c);
    await next();
  };
  app.use("/organizations/:orgId/portal", onlyItsWorkspace);
  app.use("/organizations/:orgId/portal/*", onlyItsWorkspace);
  /** The portal's own refusal as an answer, instead of a 500: its words when it said no, 502 when it didn't answer. */
  const refused = <C extends Context>(c: C, error: unknown) => {
    if (!(error instanceof ApprovalPortalError)) throw error;
    deps.log?.warn("approval portal call failed", { status: error.status, error: error.message });
    return error.status >= 400 && error.status < 500 && error.status !== 401
      ? apiError(c, 400, "portal.refused", error.message)
      : apiError(c, 502, "portal.unavailable", "The approval portal isn't available right now");
  };

  /**
   * The portal as the caller may see it (ADR 9001 §21): whole for an administrator, without the clients' finance for
   * everyone else, in every read and every change. A server without a portal answers 404.
   */
  const guarded = async <C extends Context<AppEnv>, T>(
    c: C,
    membership: Membership,
    run: (portal: ApprovalPortal) => Promise<T>,
  ) => {
    const portal = await portalIn(membership.orgId);
    if (!portal) return { ok: false as const, response: portalOff(c) };
    try {
      return {
        ok: true as const,
        value: await run(can(membership, "administrator") ? portal : withoutFinance(portal)),
      };
    } catch (error) {
      return { ok: false as const, response: refused(c, error) };
    }
  };

  const withPortal = async <C extends Context<AppEnv>, T>(
    c: C,
    membership: Membership,
    run: (portal: ApprovalPortal) => Promise<T>,
  ) => {
    const out = await guarded(c, membership, run);
    return out.ok ? out.value : out.response;
  };

  /**
   * The files a card carries open for every member and agent of the workspace, wherever they were made
   * (docs/adr/doug-0106-team-work-files.md), so a person puts on a card only a file they read themselves: one out of
   * their reach is refused as a file that isn't there. The card's own files, already open to the team, stay as they are.
   */
  const requireReadableFiles = async (
    orgId: string,
    userId: string,
    files: readonly { id: string }[] | undefined,
    already: readonly { id: string }[] = [],
  ) => {
    const have = new Set(already.map((f) => f.id));
    for (const file of files ?? []) {
      if (have.has(file.id)) continue;
      if (!(await fileRefOf(db, userId, orgId, file.id))) throw new NotFoundError("File not found");
    }
  };

  /**
   * After a person changed a card: its task follows at once instead of at the worker's next pass, and an agent the
   * person just put first on it starts on the task (ADR 9001 §11). Never fails the change: the worker's pass repairs.
   */
  const inStep = async (
    orgId: string,
    userId: string,
    cardId: string,
    leadBefore: string | null,
    lead: string | null,
  ) => {
    const portal = await portalIn(orgId);
    if (!portal) return;
    const taskDeps = { db, pubsub: adapters.pubsub, log: deps.log };
    try {
      await syncPortalTasks(taskDeps, portal, orgId, { cardId });
      if (lead && lead !== leadBefore) {
        const ref = (await portalTaskRefs(db, orgId, cardId)).get(cardId);
        if (ref?.assignee?.type === "agent" && ref.assignee.id === lead) {
          await startPortalAgent(taskDeps, userId, orgId, cardId, lead);
          deps.wakeWorkers?.();
        }
      }
    } catch (error) {
      deps.log?.warn("approval portal: a card's task could not follow it", {
        card: cardId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  workspace.get(
    "/portal/tasks",
    {
      summary: "Each card's task: its id and number, to open it from the board (members)",
      responses: {
        200: json(
          z.object({
            tasks: z.array(
              z.object({
                cardId: scalar.text,
                id: scalar.text,
                number: scalar.integer,
                work: z
                  .object({
                    agentId: scalar.text,
                    state: z.enum(["working", "queued"]),
                    place: scalar.nullableInteger,
                  })
                  .nullable()
                  .openapi({
                    description:
                      "The agent on the card at work on it now, or the task waiting its turn in the agent's queue (`place`: 1 is next, by production day); null: neither.",
                  }),
              }),
            ),
          }),
        ),
        ...errors,
        404: off,
      },
    },
    async (c, { orgId }, userId) => {
      await requirePermission(db, userId, orgId, "read");
      if (!adapters.approvalPortal) return portalOff(c);
      const [refs, work] = await Promise.all([portalTaskRefs(db, orgId), portalAgentWork(db, orgId)]);
      return c.json(
        {
          tasks: [...refs].map(([cardId, ref]) => ({
            cardId,
            id: ref.id,
            number: ref.number,
            work: work.get(ref.id) ?? null,
          })),
        },
        200,
      );
    },
  );

  workspace.get(
    "/portal",
    {
      summary: "The approval portal's clients, each with its counts per column (members)",
      responses: {
        200: json(
          z.object({
            clients: z.array(
              z.object({
                client: scalar.text,
                counts: Counts,
                open: scalar.integer,
                next: scalar.nullableText,
                color: z.enum(PORTAL_CLIENT_COLORS).nullable(),
                logo: described.nullableText("Where the client's logo is read; null: none."),
                name: described.nullableText("The name the team gave the client; null: the one its id reads as."),
                mode: z.enum(PORTAL_BOARD_MODES).openapi({
                  description:
                    "`schedule`: the strategic schedule, by week and date. `production`: a board of the work's states, no dates (ADR 9001 §21).",
                }),
                madeAs: z.enum(PORTAL_MADE_AS).nullable().openapi({
                  description: "What it was made as in Gestão de projetos; null: it came from the portal.",
                }),
                portalPolicy: PortalPolicySchema.openapi({
                  description:
                    "`optional`: team can move cards across all stages and record external approval. `required`: cards must go through the client portal past production.",
                }),
              }),
            ),
            hidden: z
              .array(z.object({ client: scalar.text, name: scalar.nullableText }))
              .openapi({ description: "Clients the team hid: out of `clients` and every list, until shown again." }),
            state: State,
          }),
        ),
        ...portalErrors,
      },
    },
    async (c, { orgId }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      return withPortal(c, membership, async (portal) => {
        const [{ summaries, naming }, state] = await Promise.all([
          portalClientNaming(db, orgId).then(async (naming) => ({
            naming,
            summaries: await portalOverview(portal, reviewsOf(orgId), naming.made.keys(), workflowsOf(orgId)),
          })),
          portal.state(),
        ]);
        return c.json(
          {
            clients: summaries
              .filter((summary) => !naming.hidden.has(summary.client))
              .map((summary) => ({
                ...summary,
                logo: summary.logo ? portalLogoPath(orgId, summary.client, summary.logo) : null,
                name: naming.names.get(summary.client) ?? null,
                mode: naming.modes.get(summary.client) ?? ("schedule" as const),
                madeAs: naming.made.get(summary.client) ?? null,
                portalPolicy: naming.policies.get(summary.client) ?? ("optional" as const),
              })),
            hidden: [...naming.hidden].sort().map((client) => ({ client, name: naming.names.get(client) ?? null })),
            state,
          },
          200,
        );
      });
    },
  );

  workspace.get(
    "/portal/clients/{client}",
    {
      summary: "One client's board: the team's cards and the portal's posts by column (members)",
      params: OrgParams.extend({ client: ClientId }),
      responses: {
        200: json(
          z.object({
            client: scalar.text,
            state: State,
            portalPolicy: PortalPolicySchema,
            cards: z.object({
              todo: z.array(BoardCard),
              doing: z.array(BoardCard),
              approval: z.array(BoardCard),
              adjusting: z.array(BoardCard),
              approved: z.array(BoardCard),
              scheduled: z.array(BoardCard),
              posted: z.array(BoardCard),
            }),
            items: z.object({
              approval: z.array(Item),
              adjusting: z.array(Item),
              approved: z.array(Item),
              scheduled: z.array(Item),
              posted: z.array(Item),
            }),
          }),
        ),
        ...portalErrors,
      },
    },
    async (c, { orgId, client }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      return withPortal(c, membership, async (portal) => {
        const [board, portalPolicy] = await Promise.all([
          portalBoard(portal, client, reviewsOf(orgId), workflowsOf(orgId)),
          portalPolicyOf(db, orgId, client),
        ]);
        return c.json({ ...board, portalPolicy }, 200);
      });
    },
  );

  workspace.post(
    "/portal/cards",
    {
      summary: "Create a card: a post the team still has to make (assign_work)",
      body: body(
        z
          .object({ client: ClientId, ...CardFields })
          .partial()
          .required({ client: true, title: true }),
      ),
      responses: { 200: json(z.object({ card: Card })), ...portalErrors },
    },
    async (c, { orgId }) => {
      const { client, ...input } = c.req.valid("json");
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        await requireReadableFiles(orgId, user.id, input.files);
        const card = await portal.createCard(client, input, user.id);
        await inStep(orgId, user.id, card.id, null, card.members[0] ?? null);
        return c.json({ card }, 200);
      });
    },
  );

  workspace.patch(
    "/portal/cards/{cardId}",
    {
      summary: "Change a card or move it between `todo` and `doing` (assign_work)",
      params: OrgParams.extend({ cardId: CardId }),
      body: body(z.object(CardFields).partial()),
      responses: { 200: json(z.object({ card: Card })), ...portalErrors },
    },
    async (c, { orgId, cardId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        const patch = c.req.valid("json");
        const before =
          patch.members || patch.files || patch.done !== undefined || patch.state !== undefined
            ? (await portal.cards()).find((card) => card.id === cardId)
            : undefined;
        if (patch.done === true && before && !before.item && !before.material && !before.finance) {
          const policy = await portalPolicyOf(db, orgId, before.client);
          if (policy === "required") {
            throw new ValidationError(
              "This client requires sending to the approval portal before marking deliverables complete",
              "portal.portal_required",
            );
          }
        }
        await requireReadableFiles(orgId, user.id, patch.files, before?.files);
        const card = await portal.updateCard(cardId, patch, user.id);
        if (before) {
          await syncPortalWorkflowOnCardPatch(db, orgId, {
            before,
            after: card,
            patchState: patch.state,
            patchDone: patch.done,
            userId: user.id,
          }).catch(() => {});
        }
        await inStep(orgId, user.id, card.id, before?.members[0] ?? null, card.members[0] ?? null);
        return c.json({ card }, 200);
      });
    },
  );

  workspace.post(
    "/portal/cards/{cardId}/stage",
    {
      summary:
        "Move a card to any workflow stage, record external approval with channel, or mark delivered (assign_work)",
      params: OrgParams.extend({ cardId: CardId }),
      body: objectBody({
        client: ClientId.optional(),
        stage: z.enum(PORTAL_COLUMNS),
        approvalChannel: ApprovalChannelSchema.nullable().optional(),
        note: z.string().trim().max(PORTAL_WORKFLOW_NOTE_MAX).nullable().optional(),
      }),
      responses: {
        200: json(z.object({ card: Card, stage: z.enum(PORTAL_COLUMNS), workflow: CardWorkflowSchema })),
        ...portalErrors,
      },
    },
    async (c, { orgId, cardId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        const input = c.req.valid("json");
        const moved = await movePortalCardStage({ db, portal }, orgId, {
          cardId,
          client: input.client,
          stage: input.stage,
          approvalChannel: input.approvalChannel,
          note: input.note,
          userId: user.id,
          userName: user.name,
        });
        await inStep(orgId, user.id, moved.card.id, moved.card.members[0] ?? null, moved.card.members[0] ?? null);
        return c.json({ card: moved.card, stage: moved.stage, workflow: moved.workflow }, 200);
      });
    },
  );

  workspace.get(
    "/portal/cards/{cardId}/history",
    {
      summary: "Chronological movement, external approval, delivery, and portal-send history for a card (members)",
      params: OrgParams.extend({ cardId: CardId }),
      responses: {
        200: json(z.object({ events: z.array(CardEvent) })),
        ...portalErrors,
      },
    },
    async (c, { orgId, cardId }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      return withPortal(c, membership, async (portal) => {
        const card = (await portal.cards()).find((row) => row.id === cardId);
        if (!card) return apiError(c, 404, "not_found", "No such card");
        const events = await listPortalCardEvents(db, orgId, cardId);
        return c.json({ events }, 200);
      });
    },
  );

  workspace.delete(
    "/portal/cards/{cardId}",
    {
      summary: "Delete a card (assign_work)",
      params: OrgParams.extend({ cardId: CardId }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, cardId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        await safeDeleteCard(db, portal, orgId, cardId, user.id);
        await cancelPortalTask(
          { db, pubsub: adapters.pubsub, log: deps.log },
          { type: "person", userId: user.id },
          orgId,
          cardId,
        ).catch(() => {});
        return c.body(null, 204);
      });
    },
  );

  workspace.post(
    "/portal/send",
    {
      summary: "Send Drive files to a client's approval (assign_work)",
      description:
        "Each file is read as the caller may download it, then goes to the portal through the bridge. Only the client, the type and the files are required: what a post still lacks comes back in the job's `missing`. Answers at once with the job; read `GET …/portal/jobs/{jobId}` until it is `done` or `failed` (a video takes minutes). `card`: the board's card this send finishes, removed once it is done. The same `key` never sends twice. 429 past 30 sends a minute.",
      body: objectBody({
        client: ClientId,
        type: z.enum(PORTAL_TYPES),
        artifactIds: z.array(scalar.uuid).min(1).max(PORTAL_SEND_FILES),
        coverArtifactId: scalar.optionalUuid,
        title: z.string().max(120).optional(),
        caption: z.string().max(5000).optional(),
        editor: z.string().max(40).optional(),
        card: CardId.optional(),
        key: z.string().max(120).optional(),
      }),
      responses: {
        200: json(z.object({ job: Job })),
        429: errorResponse("Too many sends"),
        ...portalErrors,
      },
    },
    async (c, { orgId }) => {
      const input = c.req.valid("json");
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      const artifacts = deps.extras?.artifacts;
      if (!artifacts) throw new Error("artifacts are not configured on this server");
      if (!(await adapters.rateLimiter.consume(`portal-send:${user.id}`, PORTAL_SENDS_PER_PERSON)).allowed) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      return withPortal(c, membership, async (portal) => {
        const job = await sendForApproval(portal, personPortalReader(artifacts, user.id, orgId, portalVideoCopies), {
          ...input,
          // The agent that made the art holds the post when the person names nobody (doug-0105 §1).
          editor: input.editor || (await portalAuthorOf(db, orgId, input.artifactIds)) || undefined,
          key: input.key ? `${orgId}:${input.key}` : undefined,
          by: user.id,
        });
        if (job.state !== "failed" && input.card) {
          await clearCardManualWorkflowOnSend(db, orgId, {
            cardId: input.card,
            client: input.client,
            userId: user.id,
          }).catch(() => {});
        }
        if (job.state !== "failed" && (input.card || job.item)) {
          await syncPortalTaskForItem({ db, pubsub: adapters.pubsub, log: deps.log }, portal, orgId, {
            cardId: input.card,
            client: input.client,
            itemId: job.item ?? undefined,
          });
        }
        return c.json({ job }, 200);
      });
    },
  );

  workspace.get(
    "/portal/jobs/{jobId}",
    {
      summary: "How a send is going (members)",
      params: OrgParams.extend({ jobId: z.string().regex(/^[0-9a-f]{8,32}$/) }),
      responses: { 200: json(z.object({ job: Job })), ...portalErrors },
    },
    async (c, { orgId, jobId }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      return withPortal(c, membership, async (portal) => {
        const job = await portal.job(jobId);
        if (!job) return apiError(c, 404, "not_found", "No such send");
        const verified = await verifyDonePortalJob(portal, job, userId);
        return c.json({ job: verified }, 200);
      });
    },
  );

  // Everything the client said on a post and its history, for the team (docs/adr/doug-0105-client-portal-loop.md §4):
  // each version's points with words, voice notes, prints and links. The installation's own portal only; a bridge's
  // posts are not kept here, so they read as none.
  workspace.get(
    "/portal/clients/{client}/items/{itemId}/history",
    {
      summary: "What the client said on a post and what happened to it, oldest first",
      params: OrgParams.extend({ client: ClientId, itemId: ItemId }),
      responses: returns.object({ notes: z.array(PostNote), events: z.array(PostEvent) }),
    },
    async (c, { orgId, client, itemId }, userId) => {
      await requirePermission(db, userId, orgId, "read");
      const history = await teamPostHistory(db, orgId, client, itemId);
      if (!history) return apiError(c, 404, "portal.no_history", "This post has no history here");
      return c.json(history, 200);
    },
  );

  // A voice note (`voice`) or a print the client sent with a note, played or opened by the team. Its own type, never a
  // page: `sandbox` and `nosniff`, as the thumbnails.
  app.get("/organizations/:orgId/portal/notes/:noteId/files/:fileId", async (c) => {
    const orgId = c.req.param("orgId");
    await requirePermission(db, c.get("user").id, orgId, "read");
    const fileId = c.req.param("fileId");
    if (fileId !== "voice" && !isUuid(fileId)) {
      return apiError(c, 404, "portal.no_file", "No such file");
    }
    const file = await teamNoteFile({ db, blobs: adapters.platformBlobs }, orgId, c.req.param("noteId"), fileId);
    if (!file) return apiError(c, 404, "portal.no_file", "No such file");
    return new Response(file.body as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": file.contentType,
        "content-length": String(file.body.length),
        "content-disposition": contentDisposition(file.name),
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        "cache-control": "private, max-age=3600",
      },
    });
  });

  // A post's thumbnail for the apps' lists (Decisões' rows): its cover, first picture or video's first frame as a small
  // WebP (`portalItemThumbnail`), for the workspace's members as every portal read; its Review files read as their
  // full copies are. `v` (the post's version) names it, so a phone keeps it for good; 404 when there is nothing to show
  // and the app keeps its icon. Shown in an <img>: its own type, never sniffed, never a page.
  app.get("/organizations/:orgId/portal/clients/:client/items/:itemId/thumbnail", async (c) => {
    const orgId = c.req.param("orgId");
    const userId = c.get("user").id;
    await requirePermission(db, userId, orgId, "read");
    const files = deps.extras?.artifacts;
    if (!adapters.approvalPortal || !files) return portalOff(c);
    const thumb = await portalItemThumbnail(
      { db, artifacts: files, blobs: adapters.platformBlobs },
      userId,
      orgId,
      c.req.param("client"),
      c.req.param("itemId"),
    );
    if (!thumb) return apiError(c, 404, "portal.no_thumbnail", "This post has no picture to show");
    return new Response(thumb.body, {
      headers: {
        "content-type": thumb.contentType,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        "cache-control": c.req.query("v") ? "private, max-age=31536000, immutable" : "private, max-age=300",
      },
    });
  });

  workspace.patch(
    "/portal/clients/{client}/items/{itemId}",
    {
      summary: "Complete or change a post at the portal: title, caption, date, status, editor (assign_work)",
      params: OrgParams.extend({ client: ClientId, itemId: ItemId }),
      body: body(
        z
          .object({
            title: z.string().trim().min(1).max(120),
            caption: z.string().max(5000),
            // A date is only cleared here; it is set by scheduling the post (ADR 9001, addendum 2026-11-17).
            scheduledFor: z.null(),
            // Scheduled and posted come from the portal itself, never from an edit.
            status: z.enum(PORTAL_STATUSES).exclude(["scheduled", "published"]),
            editor: z.string().max(40),
          })
          .partial(),
      ),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client, itemId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        await portal.editItem(client, itemId, c.req.valid("json"), user.id);
        await syncPortalTaskForItem({ db, pubsub: adapters.pubsub, log: deps.log }, portal, orgId, {
          client,
          itemId,
        });
        return c.body(null, 204);
      });
    },
  );

  workspace.delete(
    "/portal/clients/{client}/items/{itemId}",
    {
      summary: "Delete a post sent to the portal, before it is scheduled (assign_work)",
      description:
        "Waiting on the client, in adjustment or approved: the client no longer sees it. A post already released to the publishing service is refused (409). The card it was sent from goes with it, and that card's task is canceled.",
      params: OrgParams.extend({ client: ClientId, itemId: ItemId }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client, itemId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        const sentFrom = (await portal.cards(client).catch(() => [])).filter((card) => card.item === itemId);
        await portal.deleteItem(client, itemId, user.id);
        // The card that became this post would come back to the board as work to do: it leaves with it (files backed up).
        for (const card of sentFrom) {
          await safeDeleteCard(db, portal, orgId, card.id, user.id).catch(() => {});
          await cancelPortalTask(
            { db, pubsub: adapters.pubsub, log: deps.log },
            { type: "person", userId: user.id },
            orgId,
            card.id,
          ).catch(() => {});
        }
        return c.body(null, 204);
      });
    },
  );

  // Take a post off the portal without deleting it, list taken-off posts, and bring one back.
  const ArchivedItem = Item.extend({ archivedAt: scalar.nullableText, archivedBy: scalar.nullableText });

  workspace.get(
    "/portal/clients/{client}/archived",
    {
      summary: "A client's posts taken off the portal, the latest first (members)",
      params: OrgParams.extend({ client: ClientId }),
      responses: { 200: json(z.object({ items: z.array(ArchivedItem) })), ...portalErrors },
    },
    async (c, { orgId, client }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      return withPortal(c, membership, async (portal) => {
        return c.json({ items: portal.archivedItems ? await portal.archivedItems(client) : [] }, 200);
      });
    },
  );

  workspace.post(
    "/portal/clients/{client}/items/{itemId}/archive",
    {
      summary: "Take a post off the portal without deleting it, undone by restore (assign_work)",
      description:
        "The client no longer sees it, nor is told of it. Its files, notes and card stay. A post already released for publication is refused.",
      params: OrgParams.extend({ client: ClientId, itemId: ItemId }),
      body: objectBody({ reason: z.string().max(300).optional() }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client, itemId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        if (!portal.archiveItem) return portalOff(c);
        await portal.archiveItem(client, itemId, user.id, c.req.valid("json").reason);
        return c.body(null, 204);
      });
    },
  );

  workspace.post(
    "/portal/clients/{client}/items/{itemId}/restore",
    {
      summary: "Bring back a post taken off the portal, as it was (assign_work)",
      params: OrgParams.extend({ client: ClientId, itemId: ItemId }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client, itemId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        if (!portal.restoreItem) return portalOff(c);
        await portal.restoreItem(client, itemId, user.id);
        return c.body(null, 204);
      });
    },
  );

  workspace.post(
    "/portal/clients/{client}/items/{itemId}/schedule",
    {
      summary:
        "Schedule an approved post: released at the portal, which takes it to the publishing service (assign_work)",
      description:
        "Only a post the client approved, at a time in the future. The post turns `scheduled` once the publishing service has it, usually within minutes; until then it stays `approved` with its date.",
      params: OrgParams.extend({ client: ClientId, itemId: ItemId }),
      body: objectBody({ scheduledFor: z.string().regex(PORTAL_WHEN).max(40) }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client, itemId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      return withPortal(c, membership, async (portal) => {
        await portal.scheduleItem(client, itemId, c.req.valid("json").scheduledFor, user.id);
        await syncPortalTaskForItem({ db, pubsub: adapters.pubsub, log: deps.log }, portal, orgId, {
          client,
          itemId,
        });
        return c.body(null, 204);
      });
    },
  );

  workspace.post(
    "/portal/clients/{client}/items/{itemId}/approve",
    {
      summary: "Approve a post in the client's place, when the client stopped answering (administrator)",
      description:
        "ADR 9001 §19. Only a post waiting on the client (sent, seen, or its new version sent). It turns `approved` at the portal, as a client's approval would, and the card it came from says who approved it and why.",
      params: OrgParams.extend({ client: ClientId, itemId: ItemId }),
      body: objectBody({
        note: z.string().trim().max(TEAM_APPROVAL_NOTE).optional(),
        channel: ApprovalChannelSchema.nullable().optional(),
      }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client, itemId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "administrator");
      return withPortal(c, membership, async (portal) => {
        const parsed = c.req.valid("json");
        const note = parsed.note || undefined;
        const channel = parsed.channel ?? undefined;
        const post = await approveForClient(portal, {
          client,
          item: itemId,
          note,
          channel,
          by: user.id,
          byName: user.name,
        });
        const linked = (await portal.cards(client).catch(() => [])).find((card) => card.item === itemId);
        if (linked) {
          await recordPortalCardEvent(db, {
            orgId,
            client,
            cardId: linked.id,
            kind: "external_approved",
            fromStage: "approval",
            toStage: "approved",
            channel: channel ?? null,
            note: note ?? null,
            byUserId: user.id,
          }).catch(() => {});
        }
        await recordAudit(db, {
          orgId,
          actor: { type: "person", id: user.id },
          action: "portal.approved_for_client",
          target: { type: "portal_post", id: `${client}/${itemId}` },
          details: { title: post.title, client, ...(channel ? { channel } : {}), ...(note ? { note } : {}) },
        });
        await syncPortalTaskForItem({ db, pubsub: adapters.pubsub, log: deps.log }, portal, orgId, {
          client,
          itemId,
        });
        return c.body(null, 204);
      });
    },
  );

  // ── The strategic schedule (ADR 9001 §8) ──────────────────────────────────────────────────────────────────────

  workspace.get(
    "/portal/pipeline",
    {
      summary: "Everything not posted yet across every client, one entry each: the overview's pipeline (members)",
      description:
        "A team's card or a post at the portal no card stands for, with its stage, the members on it, its production and post dates, whether it is late, and the client's note when it waits on an adjustment (and when it was written), and a card's first file.",
      responses: {
        200: json(
          z.object({
            day: scalar.text,
            state: State,
            entries: z.array(
              z.object({
                client: scalar.text,
                kind: z.enum(["card", "post"]),
                id: scalar.text,
                title: scalar.text,
                type: z.enum(PORTAL_TYPES),
                stage: z.enum(PORTAL_COLUMNS),
                members: z.array(scalar.text),
                produceOn: scalar.nullableText,
                postOn: scalar.nullableText,
                late: scalar.boolean,
                note: scalar.nullableText,
                noteAt: scalar.nullableText,
                file: z.object({ id: scalar.text, name: scalar.text }).nullable(),
                picture: described.nullableText(
                  "A post with no Drive file (sent with no card): its picture at this server's portal, read at `…/portal/pictures/{picture}`; null: none.",
                ),
                link: scalar.nullableText,
                review: CardReview,
                updatedAt: scalar.number,
              }),
            ),
          }),
        ),
        ...portalErrors,
      },
    },
    async (c, { orgId }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      const out = await guarded(c, membership, (portal) =>
        portalPipeline(portal, undefined, undefined, reviewsOf(orgId), workflowsOf(orgId)),
      );
      if (!out.ok) return out.response;
      const { hidden } = await portalClientNaming(db, orgId);
      const entries = out.value.entries.filter((e) => !hidden.has(e.client));
      const pictures = await portalPostPictures(
        db,
        orgId,
        entries.filter((e) => e.kind === "post" && !e.file).map((e) => e.id),
      );
      return c.json(
        {
          ...out.value,
          entries: entries.map((e) => ({ ...e, picture: e.file ? null : (pictures.get(e.id) ?? null) })),
        },
        200,
      );
    },
  );

  workspace.get(
    "/portal/to-schedule",
    {
      summary: "Approved posts nobody scheduled yet, across every client, the longest waiting first (members)",
      description:
        "What waits for a person of the team to schedule by hand: Home lists them under Waiting on you. A post only gets a date when someone schedules it (ADR 9001, addendum 2026-11-17).",
      responses: { 200: json(z.object({ items: z.array(Item) })), ...portalErrors },
    },
    async (c, { orgId }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      const out = await guarded(c, membership, async (portal) => ({ items: await portalToSchedule(portal) }));
      if (!out.ok) return out.response;
      const { hidden } = await portalClientNaming(db, orgId);
      return c.json({ items: out.value.items.filter((item) => !hidden.has(item.client)) }, 200);
    },
  );

  workspace.get(
    "/portal/clients/{client}/plan",
    {
      summary:
        "A client's strategic schedule: its lists with their cards, the labels, and posts no card stands for (members)",
      params: OrgParams.extend({ client: ClientId }),
      responses: {
        200: json(
          z.object({
            client: scalar.text,
            state: State,
            portalPolicy: PortalPolicySchema,
            lists: z.array(List.extend({ cards: z.array(PlanCard) })),
            unlisted: z.array(PlanCard),
            loose: z.array(Item),
            labels: z.array(Label),
          }),
        ),
        ...portalErrors,
      },
    },
    async (c, { orgId, client }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      const out = await guarded(c, membership, async (portal) => {
        const [plan, portalPolicy] = await Promise.all([
          portalPlan(portal, client, reviewsOf(orgId), workflowsOf(orgId)),
          portalPolicyOf(db, orgId, client),
        ]);
        return { ...plan, portalPolicy };
      });
      return out.ok ? c.json(out.value, 200) : out.response;
    },
  );

  workspace.get(
    "/portal/mine",
    {
      summary: "What the caller has to make: the cards they are on that aren't out yet, by production date (members)",
      description:
        "`late` (production date before today), `today`, `next` and `undated`. Today is the portal's own day. A card leaves once its post is with the client, approved or out.",
      responses: {
        200: json(
          z.object({
            day: scalar.text,
            late: z.array(PlanCard),
            today: z.array(PlanCard),
            next: z.array(PlanCard),
            undated: z.array(PlanCard),
            inReview: z.array(PlanCard).optional(),
          }),
        ),
        ...portalErrors,
      },
    },
    async (c, { orgId }) => {
      const user = c.get("user");
      const membership = await requirePermission(db, user.id, orgId, "read");
      const queue = await portalQueueOf(db, orgId, user.id);
      const out = await guarded(c, membership, (portal) =>
        myPortalWork(portal, user.id, undefined, undefined, reviewsOf(orgId), queue, workflowsOf(orgId)),
      );
      if (!out.ok) return out.response;
      const work = out.value;
      const { hidden } = await portalClientNaming(db, orgId);
      const shown = <T extends { client: string }>(cards: T[]) => cards.filter((card) => !hidden.has(card.client));
      return c.json(
        {
          day: work.today,
          late: shown(work.late),
          today: shown(work.today_),
          next: shown(work.next),
          undated: shown(work.undated),
          inReview: shown(work.inReview),
        },
        200,
      );
    },
  );

  workspace.post(
    "/portal/clients/{client}/lists",
    {
      summary: "Add a list to a client's schedule; a name it already has answers that list (assign_work)",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({ name: ListName, kind: ListKind.optional(), week: Week.nullable().optional() }),
      responses: { 200: json(z.object({ list: List })), ...portalErrors },
    },
    async (c, { orgId, client }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const { name, kind, week } = c.req.valid("json");
      const out = await guarded(c, membership, (portal) => portal.createList(client, name, kind, week ?? null));
      return out.ok ? c.json({ list: out.value }, 200) : out.response;
    },
  );

  workspace.put(
    "/portal/clients/{client}/lists/order",
    {
      summary: "Reorder a client's lists: every list once, in the new order (assign_work)",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({ ids: z.array(ListId).max(200) }),
      responses: { 200: json(z.object({ lists: z.array(List) })), ...portalErrors },
    },
    async (c, { orgId, client }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const out = await guarded(c, membership, (portal) => portal.orderLists(client, c.req.valid("json").ids));
      return out.ok ? c.json({ lists: out.value }, 200) : out.response;
    },
  );

  workspace.patch(
    "/portal/lists/{listId}",
    {
      summary: "Rename a list, set its week, or move it between the schedule and the client's materials (assign_work)",
      params: OrgParams.extend({ listId: ListId }),
      body: body(
        z
          .object({ name: ListName.optional(), kind: ListKind.optional(), week: Week.nullable().optional() })
          .refine((v) => v.name !== undefined || v.kind !== undefined || v.week !== undefined, {
            message: "Give a name, a kind or a week",
          }),
      ),
      responses: { 200: json(z.object({ list: List })), ...portalErrors },
    },
    async (c, { orgId, listId }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const { name, kind, week } = c.req.valid("json");
      const out = await guarded(c, membership, async (portal) => {
        // The week goes first: an outside portal from before weeks answers without it (its write changed nothing),
        // and then nothing else is written either, so the request is applied whole or refused whole.
        let list = week !== undefined ? await portal.setListWeek(listId, week) : null;
        if (week && !list?.week) return null;
        if (name !== undefined) list = await portal.renameList(listId, name);
        if (kind !== undefined) list = await portal.setListKind(listId, kind);
        return list as NonNullable<typeof list>;
      });
      if (!out.ok) return out.response;
      // Said in plain words, never a silent save.
      if (!out.value) return apiError(c, 409, "portal.no_weeks", "This approval portal doesn't keep a list's week");
      return c.json({ list: out.value }, 200);
    },
  );

  workspace.delete(
    "/portal/lists/{listId}",
    {
      summary: "Delete a list; its cards stay, in no list (assign_work)",
      params: OrgParams.extend({ listId: ListId }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, listId }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const out = await guarded(c, membership, (portal) => portal.deleteList(listId));
      return out.ok ? c.body(null, 204) : out.response;
    },
  );

  workspace.get(
    "/portal/labels",
    {
      summary: "The team's labels, the same for every client (members)",
      responses: { 200: json(z.object({ labels: z.array(Label) })), ...portalErrors },
    },
    async (c, { orgId }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      const out = await guarded(c, membership, (portal) => portal.labels());
      return out.ok ? c.json({ labels: out.value }, 200) : out.response;
    },
  );

  workspace.post(
    "/portal/labels",
    {
      summary: "Create a label (assign_work)",
      body: objectBody({ name: LabelName, color: z.enum(PORTAL_LABEL_COLORS) }),
      responses: { 200: json(z.object({ label: Label })), ...portalErrors },
    },
    async (c, { orgId }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const { name, color } = c.req.valid("json");
      const out = await guarded(c, membership, (portal) => portal.createLabel(name, color));
      return out.ok ? c.json({ label: out.value }, 200) : out.response;
    },
  );

  workspace.patch(
    "/portal/labels/{labelId}",
    {
      summary: "Rename or recolour a label (assign_work)",
      params: OrgParams.extend({ labelId: LabelId }),
      body: body(z.object({ name: LabelName, color: z.enum(PORTAL_LABEL_COLORS) }).partial()),
      responses: { 200: json(z.object({ label: Label })), ...portalErrors },
    },
    async (c, { orgId, labelId }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const out = await guarded(c, membership, (portal) => portal.updateLabel(labelId, c.req.valid("json")));
      return out.ok ? c.json({ label: out.value }, 200) : out.response;
    },
  );

  workspace.delete(
    "/portal/labels/{labelId}",
    {
      summary: "Delete a label; it leaves every card (assign_work)",
      params: OrgParams.extend({ labelId: LabelId }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, labelId }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const out = await guarded(c, membership, (portal) => portal.deleteLabel(labelId));
      return out.ok ? c.body(null, 204) : out.response;
    },
  );

  // What an approval in the Revisor means for each client (docs/adr/doug-0010-design-review.md §8).
  workspace.get(
    "/portal/client-settings",
    {
      summary:
        "What an approved design piece does for each client: goes to the client (`portal`) or `direct` (members)",
      responses: returns.object({
        settings: z.array(
          z.object({
            client: scalar.text,
            afterApprove: z.enum(AFTER_APPROVE),
            portalPolicy: PortalPolicySchema,
          }),
        ),
      }),
    },
    async (c, { orgId }, userId) => {
      await requirePermission(db, userId, orgId, "read");
      const rows = await portalClientSettingsOf(db, orgId);
      return c.json(
        {
          settings: rows.map(
            (r) =>
              ({
                client: r.client,
                afterApprove: r.afterApprove === "direct" ? "direct" : "portal",
                portalPolicy: r.portalPolicy === "required" ? "required" : "optional",
              }) as const,
          ),
        },
        200,
      );
    },
  );

  workspace.put(
    "/portal/clients/{client}/portal-policy",
    {
      summary: "Configure whether client approval portal usage is optional or required for a client (assign_work)",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({ portalPolicy: PortalPolicySchema }),
      responses: { 200: json(z.object({ portalPolicy: PortalPolicySchema })), ...errors, 404: off },
    },
    async (c, { orgId, client }) => {
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      if (!adapters.approvalPortal) return portalOff(c);
      const portalPolicy = await setPortalClientPolicy(db, orgId, client, c.req.valid("json").portalPolicy, user.id);
      return c.json({ portalPolicy }, 200);
    },
  );

  workspace.put(
    "/portal/clients/{client}/after-approve",
    {
      summary:
        "Set what an approved design piece does for a client: to the client's approval (`portal`) or approved and scheduled on its card's day (`direct`) (assign_work)",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({ afterApprove: z.enum(AFTER_APPROVE) }),
      responses: returns.done,
    },
    async (c, { orgId, client }) => {
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      await setAfterApprove(db, orgId, client, c.req.valid("json").afterApprove, user.id);
      return c.body(null, 204);
    },
  );

  /** A change to how a client is known (its colour, its logo), in the audit log like its name and hiding. */
  const auditLook = (orgId: string, userId: string, client: string, action: string, details: Record<string, unknown>) =>
    recordAudit(db, {
      orgId,
      actor: { type: "person", id: userId },
      action,
      target: { type: "portal_client", id: client },
      details: { client, ...details },
    });

  // A client or a project made in Gestão de projetos (docs/adr/doug-0111-project-management-name.md). Where the server
  // keeps the portal itself, its side gets the client too, with its link; a bridge's portal makes its own clients.
  workspace.post(
    "/portal/clients",
    {
      summary: "Make a client or a project in Gestão de projetos (assign_work)",
      description: "Answers the id of its board, made from the name. A project starts on the production board.",
      body: objectBody({ name: z.string().trim().min(1).max(60), as: z.enum(PORTAL_MADE_AS) }),
      responses: {
        200: json(z.object({ client: scalar.text, name: scalar.text })),
        ...portalErrors,
      },
    },
    async (c, { orgId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      const { name, as } = c.req.valid("json");
      const out = await guarded(c, membership, async (portal) => {
        const known = (await portalOverview(portal)).map((s) => s.client);
        const made = await makePortalBoard(db, orgId, { name, as, known }, user.id);
        if (await embeddedIn(orgId)) {
          await upsertPortalClient(await clientDeps(orgId), orgId, { client: made.client, name: made.name }, user.id);
        }
        return made;
      });
      return out.ok ? c.json(out.value, 200) : out.response;
    },
  );

  // The portal has no rename or delete for a client: the team's name and hiding are kept here (ADR 9001, addendum
  // 2026-11-18), and change nothing at the portal.
  workspace.put(
    "/portal/clients/{client}/name",
    {
      summary: "Give a client the name the team shows, or back to the one its id reads as with null (assign_work)",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({ name: z.string().max(200).nullable() }),
      responses: { 200: json(z.object({ name: scalar.nullableText })), ...errors, 404: off },
    },
    async (c, { orgId, client }) => {
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      if (!adapters.approvalPortal) return portalOff(c);
      const name = await setPortalClientName(db, orgId, client, c.req.valid("json").name, user.id);
      return c.json({ name }, 200);
    },
  );

  workspace.put(
    "/portal/clients/{client}/hidden",
    {
      summary: "Hide a client from every list and count, or show it again (assign_work)",
      description: "Nothing changes at the portal: its posts and cards stay there, and showing it brings them back.",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({ hidden: scalar.boolean }),
      responses: { ...noContent, ...errors, 404: off },
    },
    async (c, { orgId, client }) => {
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      if (!adapters.approvalPortal) return portalOff(c);
      await setPortalClientHidden(db, orgId, client, c.req.valid("json").hidden, user.id);
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/portal/clients/{client}/mode",
    {
      summary: "Set a client's board: the strategic schedule by week, or production states with no dates (assign_work)",
      description:
        "ADR 9001 §21. Only how the apps draw the client's lists changes: its lists and cards stay as they are.",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({ mode: z.enum(PORTAL_BOARD_MODES) }),
      responses: { 200: json(z.object({ mode: z.enum(PORTAL_BOARD_MODES) })), ...errors, 404: off },
    },
    async (c, { orgId, client }) => {
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      if (!adapters.approvalPortal) return portalOff(c);
      const mode = await setPortalClientMode(db, orgId, client, c.req.valid("json").mode, user.id);
      return c.json({ mode }, 200);
    },
  );

  workspace.put(
    "/portal/clients/{client}/color",
    {
      summary: "Give a client its colour, or take it away with null (assign_work)",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({ color: z.enum(PORTAL_CLIENT_COLORS).nullable() }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      const { color } = c.req.valid("json");
      const out = await guarded(c, membership, (portal) => portal.setClientColor(client, color));
      if (!out.ok) return out.response;
      await auditLook(orgId, user.id, client, "portal.client_color_set", { color });
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/portal/clients/{client}/logo",
    {
      summary: "Set a client's logo: a square JPEG, PNG or WebP up to 2 MB (assign_work)",
      params: OrgParams.extend({ client: ClientId }),
      body: objectBody({
        imageBase64: z
          .string()
          .min(1)
          .max(3_000_000)
          .openapi({ description: "The image bytes in base64 (a data: URL prefix is accepted)." }),
        contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
      }),
      responses: {
        200: json(z.object({ logo: scalar.text })),
        429: errorResponse("Too many logo changes"),
        ...portalErrors,
      },
    },
    async (c, { orgId, client }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const limit = await adapters.rateLimiter.consume(`portal-logo:${orgId}`, { limit: 40, windowMs: 3600_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Too many logo changes. Try again later.");
      const out = await guarded(c, membership, (portal) =>
        setPortalClientLogo({ blobs: adapters.platformBlobs, portal }, orgId, client, c.req.valid("json")),
      );
      if (!out.ok) return out.response;
      await auditLook(orgId, userId, client, "portal.client_logo_set", {});
      return c.json(out.value, 200);
    },
  );

  workspace.delete(
    "/portal/clients/{client}/logo",
    {
      summary: "Remove a client's logo: back to its initials (assign_work)",
      params: OrgParams.extend({ client: ClientId }),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client }, userId) => {
      const membership = await requireChangePermission(db, userId, orgId, "assign_work");
      const out = await guarded(c, membership, (portal) =>
        removePortalClientLogo({ blobs: adapters.platformBlobs, portal }, orgId, client),
      );
      if (!out.ok) return out.response;
      await auditLook(orgId, userId, client, "portal.client_logo_removed", {});
      return c.body(null, 204);
    },
  );

  // A post's picture at this server's portal, for the workspace's members: the overview's picture of a post sent with
  // no card (`picture` in the pipeline). A file id names one version's file, which never changes: cached for good.
  app.get("/organizations/:orgId/portal/pictures/:fileId", async (c) => {
    const orgId = c.req.param("orgId");
    await requirePermission(db, c.get("user").id, orgId, "read");
    const file = await memberPortalPicture({ db, blobs: adapters.platformBlobs }, orgId, c.req.param("fileId"));
    return file ? imageFile(file) : c.json({ error: { code: "not_found", message: "No such picture" } }, 404);
  });

  // The logo's file, for the org's members, like a channel's photo. The name is a content hash: cached for good.
  app.get("/portal-logos/:orgId/:client/:file", async (c) =>
    imageFile(
      await portalClientLogoFile(
        { db, blobs: adapters.platformBlobs },
        c.get("user").id,
        c.req.param("orgId"),
        c.req.param("client"),
        c.req.param("file"),
      ),
    ),
  );

  workspace.post(
    "/portal/cards/{cardId}/comments",
    {
      summary: "Comment on a card (members who may post)",
      params: OrgParams.extend({ cardId: CardId }),
      body: objectBody({ text: z.string().trim().min(1).max(5000) }),
      responses: { 200: json(z.object({ card: Card })), ...portalErrors },
    },
    async (c, { orgId, cardId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "post");
      const out = await guarded(c, membership, (portal) => portal.comment(cardId, c.req.valid("json").text, user.id));
      return out.ok ? c.json({ card: out.value }, 200) : out.response;
    },
  );

  workspace.post(
    "/portal/cards/{cardId}/thread",
    {
      summary: "The card's conversation in its client's group, made on first use (members who may post)",
      description:
        "Where a request about the card is said: one thread per card in the client's group channel, so the group keeps every request and what was done. `thread` is null when the client has no group the person reads.",
      params: OrgParams.extend({ cardId: CardId }),
      responses: {
        200: json(
          z.object({
            thread: z.object({ channelId: scalar.text, rootId: scalar.text, created: scalar.boolean }).nullable(),
          }),
        ),
        ...portalErrors,
      },
    },
    async (c, { orgId, cardId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "post");
      const out = await guarded(
        c,
        membership,
        async (portal) => (await portal.cards()).find((card) => card.id === cardId) ?? null,
      );
      if (!out.ok) return out.response;
      if (!out.value) return apiError(c, 404, "not_found", "No such card");
      const thread = await portalCardThread({ db, pubsub: adapters.pubsub, log: deps.log }, user.id, orgId, out.value);
      return c.json({ thread }, 200);
    },
  );

  workspace.delete(
    "/portal/cards/{cardId}/comments/{commentId}",
    {
      summary: "Delete a comment: one's own, or any with assign_work",
      params: OrgParams.extend({ cardId: CardId, commentId: portalId("m") }),
      responses: { 200: json(z.object({ card: Card })), ...portalErrors },
    },
    async (c, { orgId, cardId, commentId }) => {
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "post");
      const out = await guarded(c, membership, async (portal) => {
        const card = (await portal.cards()).find((found) => found.id === cardId);
        const comment = card?.comments.find((m) => m.id === commentId);
        if (!comment) return null;
        if (comment.by !== user.id && !can(membership, "assign_work")) return "forbidden" as const;
        return portal.deleteComment(cardId, commentId);
      });
      if (!out.ok) return out.response;
      if (out.value === null) return apiError(c, 404, "not_found", "No such comment");
      if (out.value === "forbidden") return apiError(c, 403, "forbidden", "That comment isn't yours");
      return c.json({ card: out.value }, 200);
    },
  );

  // ---------- the installation's own portal: its clients and their links ----------

  // Who may see the clients and their links: only where this server keeps the workspace's portal (a bridge's clients
  // live at that service). Every route below answers `404 portal.off` elsewhere.
  const embeddedIn = (orgId: string) =>
    portalEmbeddedOf(db, adapters.approvalPortal, orgId, adapters.approvalPortalEmbedded);
  const clientDeps = async (orgId: string) => ({
    db,
    publicUrl: await portalPublicUrl(db, orgId, config.PUBLIC_URL, config.APPROVAL_PORTAL_DOMAINS),
    secret: config.DOUGBOT_SECRET,
  });
  const itsPortal = async <C extends Context>(c: C, orgId: string) => ((await embeddedIn(orgId)) ? null : portalOff(c));
  const color = z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .nullable();
  const PortalBrand = z
    .object({
      name: z.string().trim().min(1).max(80).nullable(),
      logo: z.string().max(131072).nullable(),
      primary: color,
      accent: color,
      domain: z.string().max(253).nullable(),
    })
    .strict();
  workspace.get(
    "/portal-brand",
    {
      summary: "The agency's identity and approved hosts for this workspace's client portal (configure)",
      responses: {
        200: json(z.object({ domains: z.array(scalar.text), brand: PortalBrand, defaultHost: scalar.text })),
        ...errors,
        404: off,
      },
    },
    async (c, { orgId }, userId) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      await requirePermission(db, userId, orgId, "configure");
      const settings = await portalBrandSettings(db, orgId, config.APPROVAL_PORTAL_DOMAINS);
      return c.json({ ...settings, defaultHost: new URL(config.PUBLIC_URL).hostname }, 200);
    },
  );

  workspace.put(
    "/portal-brand",
    {
      summary: "Change the agency's identity and choose an approved client portal domain (configure)",
      body: body(PortalBrand),
      responses: { ...noContent, ...errors, 404: off },
    },
    async (c, { orgId }) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "configure");
      const input = c.req.valid("json");
      await savePortalBrand(db, orgId, input, config.APPROVAL_PORTAL_DOMAINS);
      await recordAudit(db, {
        orgId,
        actor: { type: "person", id: user.id },
        action: "portal.brand_updated",
        target: { type: "portal", id: orgId },
        details: { domain: input.domain, logo: Boolean(input.logo), primary: input.primary, accent: input.accent },
      });
      return c.body(null, 204);
    },
  );

  /** What a change of a client or its link leaves in the log (audit.ts): who, what, and which one. */
  const auditClient = async (
    orgId: string,
    userId: string,
    action:
      | "portal.client_created"
      | "portal.client_updated"
      | "portal.client_removed"
      | "portal.link_made"
      | "portal.link_revoked",
    client: string,
    details: Record<string, unknown> = {},
  ) =>
    recordAudit(db, {
      orgId,
      actor: { type: "person", id: userId },
      action,
      target: { type: "portal_client", id: client },
      details,
    });

  workspace.get(
    "/portal-clients",
    {
      summary: "The installation's portal clients, each with its contacts and its own link (members)",
      description:
        "On a server that keeps its own approval portal (no bridge): each client the team makes work for, its name, its contacts told when a post waits on them, and the address of its link, `<portal-base>/p/<token>`. 404 `portal.off` when the portal is a bridge's or absent.",
      responses: {
        200: json(
          z.object({
            clients: z.array(PortalClient.omit({ link: true })),
            /** The clients' links, shown only to who may manage the portal (`assign_work`), by the client's id. */
            links: z
              .record(scalar.text, scalar.text)
              .openapi({ description: "Each client's live address; a client the caller can't manage is absent." }),
          }),
        ),
        ...errors,
        404: off,
      },
    },
    async (c, { orgId }, userId) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      const membership = await requirePermission(db, userId, orgId, "read");
      const clients = await listPortalClients(await clientDeps(orgId), orgId);
      // A client's link is its own address: a member who may read the clients sees the names and contacts, and only
      // someone who may manage the portal (`assign_work`) is given the links to send.
      const mayManage = can(membership, "assign_work");
      const links: Record<string, string> = {};
      for (const client of clients) if (mayManage && client.link) links[client.client] = client.link;
      return c.json({ clients: clients.map(({ link: _link, ...row }) => row), links }, 200);
    },
  );

  workspace.put(
    "/portal-clients/{client}",
    {
      summary: "Make a client, or change its name, contacts and colour (assign_work)",
      description:
        "The installation's own portal: a client's name, its contacts (each an `id`, a `name`, an `email` and/or a `whatsapp` with the country code) and a colour. A new client starts with a link of its own. What the team's clients are called by is `client` (lowercase letters, digits, hyphens).",
      params: OrgParams.extend({ client: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) }),
      body: objectBody({
        name: z.string().trim().min(1).max(80),
        contacts: z
          .array(
            z.object({
              id: z.string().max(80).optional(),
              name: z.string().trim().min(1).max(80),
              email: z.string().trim().max(200).nullish(),
              whatsapp: z.string().trim().max(24).nullish(),
            }),
          )
          .max(10)
          .optional(),
        color: z.enum(PORTAL_CLIENT_COLORS).nullable().optional(),
        /** The language its notices are written in; null (or absent): the workspace owner's own. */
        locale: z.enum(USER_LOCALES).nullable().optional(),
      }),
      responses: {
        200: json(z.object({ client: PortalClient })),
        ...errors,
        404: off,
      },
    },
    async (c, { orgId, client }) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      const input = c.req.valid("json");
      const existed = Boolean(await getPortalClient(db, orgId, client));
      const saved = await upsertPortalClient(await clientDeps(orgId), orgId, { client, ...input }, user.id);
      await auditClient(orgId, user.id, existed ? "portal.client_updated" : "portal.client_created", client, {
        name: saved.name,
      });
      return c.json({ client: saved }, 200);
    },
  );

  workspace.delete(
    "/portal-clients/{client}",
    {
      summary: "Remove a client and its links (assign_work)",
      params: OrgParams.extend({ client: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) }),
      responses: { ...noContent, ...errors, 404: off },
    },
    async (c, { orgId, client }) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      const found = await getPortalClient(db, orgId, client);
      await removePortalClient(db, orgId, client);
      if (found) await auditClient(orgId, user.id, "portal.client_removed", client, { name: found.name });
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/portal-clients/{client}/link",
    {
      summary: "Make a new link for a client, revoking the one before (assign_work)",
      description:
        "The client's old address stops working as the new one is made. Answers the new address, `<portal-base>/p/<token>`, to copy and send.",
      params: OrgParams.extend({ client: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) }),
      responses: {
        200: json(z.object({ link: scalar.text })),
        ...errors,
        404: off,
      },
    },
    async (c, { orgId, client }) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      const found = await getPortalClient(db, orgId, client);
      if (!found) return apiError(c, 404, "not_found", "No such client");
      const link = await makeClientLink(await clientDeps(orgId), orgId, found.id, user.id);
      await auditClient(orgId, user.id, "portal.link_made", client);
      return c.json({ link }, 200);
    },
  );

  workspace.delete(
    "/portal-clients/{client}/link",
    {
      summary: "Revoke a client's link: the address answers nothing from then on (assign_work)",
      params: OrgParams.extend({ client: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) }),
      responses: { ...noContent, ...errors, 404: off },
    },
    async (c, { orgId, client }) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      await revokeClientLink({ db }, orgId, client);
      await auditClient(orgId, user.id, "portal.link_revoked", client);
      return c.body(null, 204);
    },
  );

  // The number the portal's notices go out as, and the connected ones to pick from (docs/adr/doug-0031 §7).
  workspace.get(
    "/portal-notices",
    {
      summary: "Which of the workspace's WhatsApp numbers tells the portal's clients, and the ones it may be (members)",
      description:
        "The approval portal's notices go out by e-mail to a client's contacts, and by WhatsApp from the number chosen here, when there is one: with none, nothing goes by WhatsApp. `numbers` are the workspace's connected numbers.",
      responses: {
        200: json(
          z.object({
            number: scalar.nullableText,
            numbers: z.array(z.object({ id: scalar.text, label: scalar.text, phone: scalar.nullableText })),
          }),
        ),
        ...errors,
        404: off,
      },
    },
    async (c, { orgId }, userId) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      await requirePermission(db, userId, orgId, "read");
      const actor = await portalNoticeActorOf(db, userId, orgId);
      return c.json(await portalNoticeSettingsOf(db, orgId, actor), 200);
    },
  );

  workspace.put(
    "/portal-notices",
    {
      summary: "Set the number the portal's notices go out as, or none with null (assign_work)",
      body: objectBody({ number: scalar.nullableText }),
      responses: { ...noContent, ...errors, 404: off },
    },
    async (c, { orgId }) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      const user = c.get("user");
      await requireChangePermission(db, user.id, orgId, "assign_work");
      const actor = await portalNoticeActorOf(db, user.id, orgId);
      await setPortalNoticeNumber(db, orgId, c.req.valid("json").number, actor);
      await recordAudit(db, {
        orgId,
        actor: { type: "person", id: user.id },
        action: "portal.notice_number_set",
        target: { type: "portal", id: orgId },
        details: { number: c.req.valid("json").number },
      });
      return c.body(null, 204);
    },
  );

  // A person says a scheduled post is out (the way out of `scheduled` that this server has no publisher for). The
  // installation's own portal's alone: a bridge's portal publishes through its own publisher, and nothing here says a
  // post of its went out.
  workspace.post(
    "/portal/clients/{client}/items/{itemId}/published",
    {
      summary: "Mark a scheduled post posted: when it went out, and where, when known (assign_work)",
      description:
        "A post approved and scheduled turns `published` here, with its date and (when the team wrote one) its address: this server has no publishing service, so a person says it went out. Only a `scheduled` post takes it. The installation's own portal's alone: a bridge's answers `404 portal.off`.",
      params: OrgParams.extend({ client: ClientId, itemId: ItemId }),
      body: body(
        z
          .object({
            at: z.string().max(40).nullable().optional(),
            postUrl: z.string().url().max(2000).nullable().optional(),
          })
          .strict(),
      ),
      responses: { ...noContent, ...portalErrors },
    },
    async (c, { orgId, client, itemId }) => {
      const refused = await itsPortal(c, orgId);
      if (refused) return refused;
      const user = c.get("user");
      const membership = await requireChangePermission(db, user.id, orgId, "assign_work");
      const input = c.req.valid("json");
      const out = await guarded(c, membership, (portal) => portal.markPublished(client, itemId, input, user.id));
      if (!out.ok) return out.response;
      await recordAudit(db, {
        orgId,
        actor: { type: "person", id: user.id },
        action: "portal.published",
        target: { type: "portal_post", id: `${client}/${itemId}` },
        details: { ...(input.postUrl ? { postUrl: input.postUrl } : {}) },
      });
      const portal = await portalIn(orgId);
      if (portal) {
        await syncPortalTaskForItem({ db, pubsub: adapters.pubsub, log: deps.log }, portal, orgId, { client, itemId });
      }
      return c.body(null, 204);
    },
  );

  return app;
}
