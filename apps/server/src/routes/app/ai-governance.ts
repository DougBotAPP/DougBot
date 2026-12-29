import {
  ACCESS_REVIEW_BATCH_MAX,
  ACCESS_REVIEW_CADENCES,
  accessReviewCadence,
  aiInventory,
  aiSystemCard,
  cancelAccessReview,
  closeAccessReview,
  createAiIncident,
  DATA_CLASSES,
  decideAccessReviewItem,
  decideAccessReviewItems,
  getAccessReview,
  humanOversight,
  IMPACT_QUESTIONS,
  INCIDENT_LIMITS,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  listAccessReviews,
  listAiIncidents,
  listImpactAssessments,
  listOperationalIncidents,
  OPERATIONAL_INCIDENT_KINDS,
  OPERATIONAL_INCIDENT_STATUSES,
  OVERSIGHT_MONTHS_MAX,
  openAccessReview,
  providerDataFlows,
  REVIEW_DAYS_MAX,
  REVIEW_DAYS_MIN,
  REVIEW_EVERY_DAYS,
  refreshAccessReview,
  requireGovernanceReader,
  saveImpactAssessment,
  setAccessReviewCadence,
  updateAiIncident,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, body, described, OrgParams, organizationRoutes, returns, scalar } from "./context";
import { ApprovalsLevel } from "./schemas";

const tags = ["AI governance"];

// The words of `packages/engine/src/ai-governance/` (docs/adr/doug-0152-auditable-ai-governance.md, part 2).
const DataClass = z.enum(DATA_CLASSES).openapi("AiDataClass");
const RiskTier = z.enum(["low", "medium", "high"]).openapi("AiRiskTier");
const Severity = z.enum(INCIDENT_SEVERITIES).openapi("AiIncidentSeverity");
const IncidentStatus = z.enum(INCIDENT_STATUSES).openapi("AiIncidentStatus");
const OperationalIncidentKind = z.enum(OPERATIONAL_INCIDENT_KINDS).openapi("OperationalIncidentKind");
const OperationalIncidentStatus = z.enum(OPERATIONAL_INCIDENT_STATUSES).openapi("OperationalIncidentStatus");

const Reach = z.object({
  hash: scalar.text,
  classes: z.array(DataClass),
  connections: z
    .array(scalar.text)
    .openapi({ description: "Connection ids and `scope:<name>` of sensitive built-ins." }),
});

const ConnectionGrant = z.object({
  connectionId: scalar.text,
  kind: z.enum(["connector", "mail", "database"]),
  connector: scalar.nullableText,
  label: scalar.text,
  scopes: z.array(scalar.text),
  classes: z.array(DataClass),
  revoked: scalar.boolean,
});

const AssessmentSummary = z.object({
  id: scalar.text,
  riskTier: RiskTier,
  reviewEveryDays: scalar.integer,
  assessedAt: scalar.text,
  assessedBy: scalar.text,
  reviewDueAt: scalar.text,
  overdue: scalar.boolean,
  reachGrew: scalar.boolean,
});

const AiSystemSummarySchema = z
  .object({
    agentId: scalar.text,
    name: scalar.text,
    handle: scalar.text,
    role: scalar.text,
    model: scalar.nullableText,
    provider: scalar.nullableText,
    brain: z.enum(["api", "computer", "plan"]),
    brainKind: scalar.text,
    credentialSource: z.enum(["own_key", "platform", "plan", "computer_sign_in"]),
    credentialLabel: scalar.nullableText,
    connections: z.array(ConnectionGrant),
    builtinScopes: z.array(scalar.text),
    dataClasses: z.array(DataClass).openapi({ description: "What its grants reach, not what it read." }),
    owner: z.object({ userId: scalar.text, name: scalar.text }).nullable(),
    approvals: z.object({ level: ApprovalsLevel, own: scalar.boolean, neverAskReason: scalar.nullableText }),
    riskTier: z.enum(["low", "medium", "high", "unassessed"]),
    assessment: AssessmentSummary.nullable(),
    lastReviewAt: scalar.nullableText,
    reach: Reach,
  })
  .openapi("AiSystemSummary");

const AiSystemCardSchema = AiSystemSummarySchema.extend({
  history: z.array(
    z.object({
      id: scalar.text,
      at: scalar.text,
      action: scalar.text,
      actorType: scalar.text,
      actorId: scalar.nullableText,
      actorName: scalar.nullableText,
      details: z.record(scalar.text, z.unknown()),
    }),
  ),
}).openapi("AiSystemCard");

const Assessment = z
  .object({
    id: scalar.text,
    agentId: scalar.text,
    answers: z.record(scalar.text, scalar.boolean),
    riskTier: RiskTier,
    score: scalar.integer,
    reviewEveryDays: scalar.integer,
    assessedBy: scalar.text,
    assessedAt: scalar.text,
  })
  .openapi("AiImpactAssessment");

const Questionnaire = z
  .object({
    questions: z.array(z.object({ id: scalar.text, weight: scalar.integer })),
    reviewEveryDays: z.object({ low: scalar.integer, medium: scalar.integer, high: scalar.integer }),
    reviewDaysMin: scalar.integer,
    reviewDaysMax: scalar.integer,
  })
  .openapi("AiImpactQuestionnaire");

const ReviewSummary = z
  .object({
    id: scalar.text,
    period: scalar.text,
    status: z.enum(["open", "done", "cancelled"]),
    openedAt: scalar.text,
    openedBy: described.nullableText("Null: opened by the system on its cadence."),
    closedAt: scalar.nullableText,
    closedBy: scalar.nullableText,
    items: scalar.integer,
    decided: scalar.integer,
    cut: scalar.integer,
  })
  .openapi("AccessReviewSummary");

const ReviewItem = z
  .object({
    id: scalar.text,
    agentId: scalar.text,
    agentName: scalar.text,
    connectionId: scalar.nullableText,
    connectionLabel: scalar.nullableText,
    connectionKind: z.enum(["connector", "mail", "database"]).nullable(),
    connector: scalar.nullableText,
    scope: scalar.text,
    decision: z.enum(["keep", "cut"]).nullable(),
    decidedBy: scalar.nullableText,
    decidedAt: scalar.nullableText,
    canDecide: scalar.boolean,
    cuttable: described.boolean("False: changed on the agent's page (the right hand, mailboxes)."),
    currentlyGranted: described.boolean("Whether the agent still effectively holds this grant now."),
  })
  .openapi("AccessReviewItem");

const OversightSchema = z
  .object({
    months: z.array(scalar.text),
    agents: z.array(z.object({ agentId: scalar.text, name: scalar.text, handle: scalar.text })),
    rows: z.array(
      z.object({
        agentId: scalar.text,
        month: scalar.text,
        sensitive: scalar.integer,
        decidedByPerson: scalar.integer,
        share: scalar.nullableNumber,
      }),
    ),
    neverAsk: z.array(
      z.object({
        agentId: scalar.text,
        name: scalar.text,
        handle: scalar.text,
        reason: scalar.nullableText,
        exception: scalar.boolean,
      }),
    ),
  })
  .openapi("AiHumanOversight");

const DataFlows = z
  .object({
    months: z.array(scalar.text),
    flows: z.array(
      z.object({
        month: scalar.text,
        provider: scalar.text,
        calls: scalar.integer,
        agentIds: z.array(scalar.text),
        reachableClasses: z.array(DataClass).openapi({
          description: "Data the agents that used this provider can reach today: never a reading of what was sent.",
        }),
      }),
    ),
  })
  .openapi("AiProviderDataFlows");

const IncidentLink = z.object({ auditId: scalar.nullableUuid, operationId: scalar.nullableUuid });

const Incident = z
  .object({
    id: scalar.text,
    title: scalar.text,
    severity: Severity,
    status: IncidentStatus,
    cause: scalar.text,
    fix: scalar.text,
    prevention: scalar.text,
    system: scalar.boolean,
    openedBy: scalar.nullableText,
    openedAt: scalar.text,
    closedBy: scalar.nullableText,
    closedAt: scalar.nullableText,
    updatedAt: scalar.text,
    links: z.array(IncidentLink),
  })
  .openapi("AiIncident");

const OperationalIncident = z
  .object({
    id: scalar.text,
    agentId: scalar.text,
    agentName: scalar.nullableText,
    kind: OperationalIncidentKind,
    errorCode: scalar.nullableText,
    summary: scalar.text,
    status: OperationalIncidentStatus,
    retryCount: scalar.integer,
    createdAt: scalar.text,
    resolvedAt: scalar.nullableText,
  })
  .openapi("OperationalIncident");

const OperationalIncidentsSummary = z
  .object({
    recentTotal: scalar.integer,
    openCount: scalar.integer,
    windowDays: scalar.integer,
  })
  .openapi("OperationalIncidentsSummary");

const text = z.string().max(INCIDENT_LIMITS.text);
const IncidentPatch = z
  .object({
    title: z.string().max(INCIDENT_LIMITS.title).optional(),
    severity: Severity.optional(),
    status: IncidentStatus.optional(),
    cause: text.optional(),
    fix: text.optional(),
    prevention: text.optional(),
    links: z.array(IncidentLink).max(INCIDENT_LIMITS.links).optional(),
  })
  .strict();
const IncidentBody = IncidentPatch.extend({ title: z.string().min(1).max(INCIDENT_LIMITS.title), severity: Severity });

const MonthsQuery = z.object({ months: z.coerce.number().int().min(1).max(OVERSIGHT_MONTHS_MAX).optional() });
const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
const ReviewParams = OrgParams.extend({ reviewId: scalar.uuid });
const ItemParams = OrgParams.extend({ itemId: scalar.uuid });
const IncidentParams = OrgParams.extend({ incidentId: scalar.uuid });
const path = <T extends string>(rest: T) => `/ai-governance${rest}` as const;

/**
 * Settings › Governance's Inventário, Revisões and Incidentes (docs/adr/doug-0152-auditable-ai-governance.md, part 2).
 * Reads are the governance hub's (`canAccessGovernance`); what touches one agent asks the agent-rights helpers; the
 * register, opening and closing reviews and the cadence are owners' and administrators'.
 */
export function aiGovernanceRoutes(deps: AppDeps) {
  const { db } = deps;
  const pubsub = deps.adapters.pubsub;
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    path("/inventory"),
    {
      summary: "Every agent as an AI system: model, provider, key, reach, owner, approvals, risk and last review",
      responses: returns.object({ systems: z.array(AiSystemSummarySchema) }),
    },
    async (c, { orgId }, actorId) => c.json({ systems: await aiInventory(db, actorId, orgId) }, 200),
  );

  workspace.get(
    path("/agents/{agentId}"),
    {
      summary: "One agent's AI system card, with its change history from the audit trail",
      params: AgentParams,
      responses: returns.ok(AiSystemCardSchema),
    },
    async (c, { orgId, agentId }, actorId) => c.json(await aiSystemCard(db, actorId, orgId, agentId), 200),
  );

  workspace.get(
    path("/questionnaire"),
    {
      summary: "The impact assessment's questions and the review cadence each tier starts with",
      responses: returns.ok(Questionnaire),
    },
    async (c, { orgId }, actorId) => {
      await requireGovernanceReader(db, actorId, orgId);
      return c.json(
        {
          questions: IMPACT_QUESTIONS.map((q) => ({ id: q.id, weight: q.weight })),
          reviewEveryDays: REVIEW_EVERY_DAYS,
          reviewDaysMin: REVIEW_DAYS_MIN,
          reviewDaysMax: REVIEW_DAYS_MAX,
        },
        200,
      );
    },
  );

  workspace.get(
    path("/agents/{agentId}/assessments"),
    {
      summary: "One agent's impact assessments, newest first",
      params: AgentParams,
      responses: returns.object({ assessments: z.array(Assessment) }),
    },
    async (c, { orgId, agentId }, actorId) =>
      c.json({ assessments: await listImpactAssessments(db, actorId, orgId, agentId) }, 200),
  );

  workspace.post(
    path("/agents/{agentId}/assessments"),
    {
      summary: "Assess an agent (who manages it): every question answered; the tier is scored by the server",
      params: AgentParams,
      body: body(
        z
          .object({
            answers: z.record(scalar.text, scalar.boolean),
            reviewEveryDays: z.number().int().min(REVIEW_DAYS_MIN).max(REVIEW_DAYS_MAX).nullable().optional(),
          })
          .strict(),
      ),
      responses: returns.created(Assessment, "Saved"),
    },
    async (c, { orgId, agentId }, actorId) =>
      c.json(await saveImpactAssessment(db, actorId, orgId, agentId, c.req.valid("json")), 201),
  );

  workspace.get(
    path("/oversight"),
    {
      summary: 'Share of sensitive actions a person decided, by agent and month, and the agents on "Nunca perguntar"',
      query: MonthsQuery,
      responses: returns.ok(OversightSchema),
    },
    async (c, { orgId }, actorId) => c.json(await humanOversight(db, actorId, orgId, c.req.valid("query")), 200),
  );

  workspace.get(
    path("/data-flows"),
    {
      summary: "Which provider served which agents each month, and the data those agents can reach",
      query: MonthsQuery,
      responses: returns.ok(DataFlows),
    },
    async (c, { orgId }, actorId) => c.json(await providerDataFlows(db, actorId, orgId, c.req.valid("query")), 200),
  );

  workspace.get(
    path("/access-reviews"),
    {
      summary: "The workspace's access reviews, newest first, and how many months apart they open",
      responses: returns.object({
        reviews: z.array(ReviewSummary),
        everyMonths: described.integer("0: none opens on its own."),
      }),
    },
    async (c, { orgId }, actorId) => {
      const reviews = await listAccessReviews(db, actorId, orgId);
      return c.json({ reviews, everyMonths: await accessReviewCadence(db, orgId) }, 200);
    },
  );

  workspace.post(
    path("/access-reviews"),
    {
      summary: "Open an access review now (owners and administrators): one item per agent grant",
      responses: returns.created(ReviewSummary, "Opened"),
    },
    async (c, { orgId }, actorId) => c.json(await openAccessReview({ db, pubsub }, actorId, orgId), 201),
  );

  workspace.put(
    path("/access-review-cadence"),
    {
      summary: "How many months apart access reviews open (owners and administrators); 0 opens none on its own",
      body: body(
        z
          .object({
            everyMonths: z
              .number()
              .int()
              .refine((n) => (ACCESS_REVIEW_CADENCES as readonly number[]).includes(n)),
          })
          .strict(),
      ),
      responses: returns.object({ everyMonths: scalar.integer }),
    },
    async (c, { orgId }, actorId) => {
      const everyMonths = await setAccessReviewCadence(db, actorId, orgId, c.req.valid("json").everyMonths);
      return c.json({ everyMonths }, 200);
    },
  );

  workspace.get(
    path("/access-reviews/{reviewId}"),
    {
      summary: "One access review with the grants of the agents the caller sees",
      params: ReviewParams,
      responses: returns.object({ review: ReviewSummary, items: z.array(ReviewItem) }),
    },
    async (c, { orgId, reviewId }, actorId) => c.json(await getAccessReview(db, actorId, orgId, reviewId), 200),
  );

  workspace.post(
    path("/access-reviews/{reviewId}/refresh"),
    {
      summary: "Sync an open access review with current effective grants (owners and administrators)",
      params: ReviewParams,
      responses: returns.object({
        review: ReviewSummary,
        items: z.array(ReviewItem),
        added: scalar.integer,
        removed: scalar.integer,
      }),
    },
    async (c, { orgId, reviewId }, actorId) => c.json(await refreshAccessReview(db, actorId, orgId, reviewId), 200),
  );

  workspace.post(
    path("/access-reviews/{reviewId}/cancel"),
    {
      summary: "Cancel an open access review so a fresh one can be opened (owners and administrators)",
      params: ReviewParams,
      responses: returns.ok(ReviewSummary),
    },
    async (c, { orgId, reviewId }, actorId) => c.json(await cancelAccessReview(db, actorId, orgId, reviewId), 200),
  );

  workspace.post(
    path("/access-reviews/{reviewId}/decide-batch"),
    {
      summary: "Keep or cut several grants of an open review at once (who manages their agents)",
      params: ReviewParams,
      body: body(
        z
          .object({
            itemIds: z.array(scalar.uuid).min(1).max(ACCESS_REVIEW_BATCH_MAX),
            decision: z.enum(["keep", "cut"]),
          })
          .strict(),
      ),
      responses: returns.object({
        review: ReviewSummary,
        items: z.array(ReviewItem),
        decided: scalar.integer,
      }),
    },
    async (c, { orgId, reviewId }, actorId) =>
      c.json(await decideAccessReviewItems(db, actorId, orgId, reviewId, c.req.valid("json")), 200),
  );

  workspace.post(
    path("/access-reviews/{reviewId}/close"),
    {
      summary: "Close an access review once every grant is decided (owners and administrators)",
      params: ReviewParams,
      responses: returns.ok(ReviewSummary),
    },
    async (c, { orgId, reviewId }, actorId) => c.json(await closeAccessReview(db, actorId, orgId, reviewId), 200),
  );

  workspace.put(
    path("/access-review-items/{itemId}"),
    {
      summary: "Keep or cut one grant (who manages its agent): cut takes the grant off the agent",
      params: ItemParams,
      body: body(z.object({ decision: z.enum(["keep", "cut"]) }).strict()),
      responses: returns.ok(ReviewItem),
    },
    async (c, { orgId, itemId }, actorId) => {
      const { decision } = c.req.valid("json");
      return c.json(await decideAccessReviewItem(db, actorId, orgId, itemId, decision), 200);
    },
  );

  workspace.get(
    path("/incidents"),
    {
      summary: "The workspace's formal AI incident register and automatic operational incidents",
      responses: returns.object({
        incidents: z.array(Incident),
        operationalIncidents: z.array(OperationalIncident),
        operationalSummary: OperationalIncidentsSummary,
      }),
    },
    async (c, { orgId }, userId) => {
      const [incidents, operational] = await Promise.all([
        listAiIncidents(db, userId, orgId),
        listOperationalIncidents(db, userId, orgId),
      ]);
      return c.json({ incidents, ...operational }, 200);
    },
  );

  workspace.post(
    path("/incidents"),
    {
      summary: "File an AI incident (owners and administrators)",
      body: body(IncidentBody),
      responses: returns.created(Incident, "Filed"),
    },
    async (c, { orgId }, actorId) => c.json(await createAiIncident(db, actorId, orgId, c.req.valid("json")), 201),
  );

  workspace.patch(
    path("/incidents/{incidentId}"),
    {
      summary: "Change an AI incident (owners and administrators): links given are added",
      params: IncidentParams,
      body: body(IncidentPatch),
      responses: returns.ok(Incident),
    },
    async (c, { orgId, incidentId }, actorId) =>
      c.json(await updateAiIncident(db, actorId, orgId, incidentId, c.req.valid("json")), 200),
  );

  return app;
}
