import {
  canAccessGovernance,
  DATA_CATALOG_LIMITS,
  ForbiddenError,
  GUARDRAIL_LIMITS,
  getDataFoundation,
  getGovernanceOverview,
  getGuardrailsConfig,
  listDataSources,
  listOrgApprovalRules,
  removeOrgApprovalRule,
  requirePermission,
  scanDlpText,
  setAgentPaused,
  setDataCatalogEntry,
  setWorkspacePause,
  updateGuardrailPolicies,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, body, described, OrgParams, organizationRoutes, returns, scalar } from "./context";
import { ApprovalsLevel } from "./schemas";

const tags = ["Governance"];

// The words of `guardrails.ts` (docs/adr/doug-0136-guardrails-and-governance.md), spelled out for OpenAPI.
const DomainPolicyMode = z.enum(["off", "denylist", "allowlist"]).openapi("DomainPolicyMode");
const DlpMode = z.enum(["off", "audit", "approve", "block", "redact"]).openapi("DlpMode", {
  description:
    "`audit` records what was found, `approve` asks a person first, `block` refuses the call, `redact` sends it with each match replaced.",
});
const DlpScope = z.enum(["outbound", "all_tools"]).openapi("DlpScope");
const CodeExecApprovalScope = z.enum(["all", "host_and_risky"]).openapi("CodeExecApprovalScope");
const MandatoryApprovalCategory = z
  .enum(["external_send", "delete", "deploy", "code_exec", "browser_act", "financial"])
  .openapi("MandatoryApprovalCategory");
const DlpDetector = z.enum(["cpf", "cnpj", "creditCard", "email", "phoneBr", "pixKey", "customTerm"]);

const DlpDetectors = z.object({
  cpf: scalar.boolean,
  cnpj: scalar.boolean,
  creditCard: scalar.boolean,
  email: scalar.boolean,
  phoneBr: scalar.boolean,
  pixKey: scalar.boolean,
});

const AiSourcesPolicySchema = z
  .object({
    allowSubscriptions: scalar.boolean,
    allowFreeModels: scalar.boolean,
    blockPaidApis: scalar.boolean,
  })
  .openapi("AiSourcesPolicy");

const WorkspaceGuardrailsConfigSchema = z
  .object({
    pause: z.object({
      autonomy: scalar.boolean,
      allAgents: scalar.boolean,
      agentIds: z.array(scalar.text),
      reason: scalar.nullableText,
      updatedAt: scalar.nullableText,
      updatedByUserId: scalar.nullableText,
    }),
    domains: z.object({ mode: DomainPolicyMode, list: z.array(scalar.text) }),
    outbound: z.object({
      emailDomainsMode: DomainPolicyMode,
      emailDomains: z.array(scalar.text),
      whatsappMode: DomainPolicyMode,
      whatsappNumbers: z.array(scalar.text),
    }),
    requireApproval: z.object({
      categories: z.array(MandatoryApprovalCategory),
      tools: z.array(scalar.text),
      overrideNeverAsk: scalar.boolean,
      codeExecScope: CodeExecApprovalScope,
    }),
    dlp: z.object({ mode: DlpMode, detectors: DlpDetectors, customTerms: z.array(scalar.text), scope: DlpScope }),
    aiSources: AiSourcesPolicySchema,
  })
  .openapi("WorkspaceGuardrailsConfig");

const GovernanceStatsSchema = z.object({
  totalGuardrailEvents: scalar.number,
  dlpDetections: scalar.number,
  dlpBlocks: scalar.number,
  dlpRedactions: scalar.number,
  domainBlocks: scalar.number,
  outboundBlocks: scalar.number,
  promptInjections: scalar.number,
  policyRefusals: scalar.number,
  usageCaps: scalar.number,
  approvalsDenied: scalar.number,
});

const GovernanceOverviewSchema = z
  .object({
    config: WorkspaceGuardrailsConfigSchema,
    canEdit: scalar.boolean,
    canPause: scalar.boolean,
    canViewAudit: scalar.boolean,
    canManageAgents: scalar.boolean,
    canApproveActions: scalar.boolean,
    approvalsDefault: ApprovalsLevel,
    agentLevels: z.array(
      z.object({
        id: scalar.text,
        name: scalar.text,
        handle: scalar.text,
        approvalsLevel: ApprovalsLevel,
        approvalsLevelOwn: scalar.boolean,
        effectiveLevel: ApprovalsLevel,
        paused: scalar.boolean,
        ownerUserId: scalar.nullableText,
      }),
    ),
    approvalRulesCount: scalar.number,
    isolationSummary: z.object({
      separateOperation: scalar.boolean,
      keptNamesCount: scalar.number,
      isolatedChannelsCount: scalar.number,
      restrictedBrowserChannelsCount: scalar.number,
    }),
    brakesSummary: z.array(
      z.object({
        agentId: scalar.text,
        name: scalar.text,
        handle: scalar.text,
        costly: scalar.text,
        maxUnrequested: scalar.number,
        maxPrsPerHour: scalar.number,
        callAgents: scalar.text,
        project: scalar.text,
      }),
    ),
    stats7d: GovernanceStatsSchema,
    recentEvents: z.array(
      z.object({
        id: scalar.text,
        at: scalar.text,
        kind: scalar.text,
        action: scalar.text,
        actorName: scalar.nullableText,
        actorType: scalar.text,
        summary: scalar.text,
        outcome: scalar.nullableText,
        refusal: scalar.nullableText,
      }),
    ),
  })
  .openapi("GovernanceOverview");

// The data catalog and the 15 Data Foundation protocols (docs/adr/doug-0152-data-foundation.md).
const DataClassification = z.enum(["publica", "interna", "confidencial", "sensivel"]).openapi("DataClassification", {
  description:
    "`confidencial`: answers masked before any model reads them. `sensivel`: masked, and every call waits for a person.",
});
const DataSourceKind = z.enum(["connection", "database"]).openapi("DataSourceKind");
const DataDictionaryTerm = z.object({
  term: z.string().max(DATA_CATALOG_LIMITS.term),
  meaning: z.string().max(DATA_CATALOG_LIMITS.meaning),
});
const DataCatalogEntrySchema = z
  .object({
    kind: DataSourceKind,
    sourceId: scalar.text,
    domain: scalar.text,
    ownerUserId: scalar.nullableText,
    classification: DataClassification.nullable(),
    description: scalar.text,
    dictionary: z.array(DataDictionaryTerm),
    retentionDays: scalar.nullableNumber,
    updatedAt: scalar.text,
    updatedByUserId: scalar.nullableText,
  })
  .openapi("DataCatalogEntry");
const DataSourceSchema = z
  .object({
    kind: DataSourceKind,
    sourceId: scalar.text,
    label: scalar.text,
    service: scalar.text,
    entry: DataCatalogEntrySchema.nullable(),
  })
  .openapi("DataSource");
const DataCatalogPatchSchema = z
  .object({
    domain: z.string().max(DATA_CATALOG_LIMITS.domain).optional(),
    ownerUserId: z.string().min(1).nullable().optional(),
    classification: DataClassification.nullable().optional(),
    description: z.string().max(DATA_CATALOG_LIMITS.description).optional(),
    dictionary: z.array(DataDictionaryTerm).max(DATA_CATALOG_LIMITS.terms).optional(),
    retentionDays: z.number().int().min(1).max(DATA_CATALOG_LIMITS.retentionDays).nullable().optional(),
  })
  .strict()
  .openapi("DataCatalogPatch");
const DataFoundationSchema = z
  .object({
    items: z.array(
      z.object({
        protocol: scalar.text,
        number: scalar.number,
        status: z.enum(["active", "partial", "gap"]),
        facts: z.record(scalar.text, z.union([scalar.number, scalar.text])),
      }),
    ),
    sources: scalar.number,
    cataloged: scalar.number,
    windowDays: scalar.number,
    generatedAt: scalar.text,
  })
  .openapi("DataFoundation");
const SourceParams = z.object({ orgId: scalar.text, kind: DataSourceKind, sourceId: scalar.text });

// Request bodies: shapes and bounds only; `updateGuardrailPolicies` normalizes the entries and holds the limits.
const entries = (max: number, length: number) => z.array(z.string().max(length)).max(max);

const DlpConfigPatchSchema = z
  .object({
    mode: DlpMode.optional(),
    detectors: DlpDetectors.partial().strict().optional(),
    customTerms: entries(GUARDRAIL_LIMITS.customTerms * 2, GUARDRAIL_LIMITS.customTermLength).optional(),
    scope: DlpScope.optional(),
  })
  .strict()
  .openapi("DlpConfigPatch");

const GuardrailsPolicyPatchSchema = z
  .object({
    domains: z
      .object({ mode: DomainPolicyMode.optional(), list: entries(GUARDRAIL_LIMITS.domains * 2, 2048).optional() })
      .strict()
      .optional(),
    outbound: z
      .object({
        emailDomainsMode: DomainPolicyMode.optional(),
        emailDomains: entries(GUARDRAIL_LIMITS.emailDomains * 2, 2048).optional(),
        whatsappMode: DomainPolicyMode.optional(),
        whatsappNumbers: entries(GUARDRAIL_LIMITS.whatsappNumbers * 2, 64).optional(),
      })
      .strict()
      .optional(),
    requireApproval: z
      .object({
        categories: z.array(MandatoryApprovalCategory).max(12).optional(),
        tools: entries(GUARDRAIL_LIMITS.tools * 2, GUARDRAIL_LIMITS.toolLength).optional(),
        overrideNeverAsk: scalar.optionalBoolean,
        codeExecScope: CodeExecApprovalScope.optional(),
      })
      .strict()
      .optional(),
    dlp: DlpConfigPatchSchema.optional(),
    aiSources: AiSourcesPolicySchema.partial().strict().optional(),
  })
  .strict()
  .openapi("GuardrailsPolicyPatch");

const reason = z.string().max(GUARDRAIL_LIMITS.reasonLength).nullable().optional();

const WorkspacePauseBody = z
  .object({
    autonomy: described.optionalBoolean("Pauses the work nobody is behind (routines, rondas)."),
    allAgents: described.optionalBoolean("Pauses every agent."),
    reason,
    cancelRunning: described.optionalBoolean("Also stops what runs in that scope now."),
  })
  .strict();

const AgentPauseBody = z.object({ paused: scalar.boolean, reason, cancelRunning: scalar.optionalBoolean }).strict();

const PauseResultSchema = z
  .object({ config: WorkspaceGuardrailsConfigSchema, canceledRuns: scalar.integer })
  .openapi("GuardrailsPauseResult");

const OrgApprovalRuleSchema = z
  .object({
    id: scalar.text,
    agentId: scalar.text,
    agentName: scalar.text,
    agentHandle: scalar.text,
    connectionId: described.nullableText("Null: a command on the agent's computer."),
    server: scalar.nullableText,
    tool: scalar.text,
    toolLabel: scalar.text,
    action: described.text("The wrapped action; empty: the tool itself."),
    createdByUserId: scalar.nullableText,
    createdByName: scalar.nullableText,
    createdAt: scalar.text,
  })
  .openapi("OrgApprovalRule");

const DlpTestBody = z
  .object({
    text: z.string().max(50_000),
    dlp: DlpConfigPatchSchema.optional().openapi({ description: "Tried over the saved settings, never saved." }),
  })
  .strict();

const DlpTestResultSchema = z
  .object({
    matched: scalar.boolean,
    findings: z.array(
      z.object({
        detector: DlpDetector,
        count: scalar.integer,
        samplesMasked: z.array(scalar.text).openapi({ description: "Masked samples only, never the raw value." }),
      }),
    ),
    redacted: scalar.text,
  })
  .openapi("DlpTestResult");

const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
const RuleParams = OrgParams.extend({ ruleId: scalar.uuid });

/**
 * Settings › Governance (docs/adr/doug-0136-guardrails-and-governance.md): the overview, the policies, the kill switch,
 * every agent's "Aprovar sempre" rules and a DLP tester. Each check is the engine's; the tester writes nothing.
 */
export function governanceRoutes(deps: AppDeps) {
  const { db } = deps;
  const pubsub = deps.adapters.pubsub;
  const hub = deps.extras?.sandbox?.machines?.hub;
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/governance",
    {
      summary: "The workspace's guardrails, approval levels, isolation, brakes and last week's guardrail events",
      responses: returns.ok(GovernanceOverviewSchema),
    },
    async (c, { orgId }, userId) => c.json(await getGovernanceOverview(db, userId, orgId), 200),
  );

  workspace.put(
    "/governance/policies",
    {
      summary: "Change the domain, recipient, mandatory approval and DLP policies (admins)",
      body: body(GuardrailsPolicyPatchSchema),
      responses: returns.ok(WorkspaceGuardrailsConfigSchema),
    },
    async (c, { orgId }, userId) =>
      c.json(await updateGuardrailPolicies(db, userId, orgId, c.req.valid("json"), { pubsub }), 200),
  );

  workspace.put(
    "/governance/pause",
    {
      summary: "Pause or resume autonomous work or every agent (admins)",
      body: body(WorkspacePauseBody),
      responses: returns.ok(PauseResultSchema),
    },
    async (c, { orgId }, userId) =>
      c.json(await setWorkspacePause(db, userId, orgId, c.req.valid("json"), { pubsub, hub }), 200),
  );

  workspace.put(
    "/governance/agents/{agentId}/pause",
    {
      summary: "Pause or resume one agent (admins, or who manages it)",
      params: AgentParams,
      body: body(AgentPauseBody),
      responses: returns.ok(PauseResultSchema),
    },
    async (c, { orgId, agentId }, userId) => {
      const done = await setAgentPaused(db, userId, orgId, agentId, c.req.valid("json"), { pubsub, hub });
      return c.json(done, 200);
    },
  );

  workspace.get(
    "/governance/approval-rules",
    {
      summary: 'Every "Aprovar sempre" rule of the agents whose approvals the caller decides or manages',
      responses: returns.object({ rules: z.array(OrgApprovalRuleSchema) }),
    },
    async (c, { orgId }, userId) => {
      const rules = await listOrgApprovalRules(db, userId, orgId);
      return c.json({ rules }, 200);
    },
  );

  workspace.delete(
    "/governance/approval-rules/{ruleId}",
    {
      summary: "Remove one rule: the next call of that kind asks again",
      params: RuleParams,
      responses: returns.object({ ok: z.literal(true), agentId: scalar.text, ruleId: scalar.text }),
    },
    async (c, { orgId, ruleId }, userId) => {
      const removed = await removeOrgApprovalRule(db, userId, orgId, ruleId);
      return c.json({ ok: true as const, ...removed }, 200);
    },
  );

  workspace.post(
    "/governance/dlp/test",
    {
      summary: "Try the DLP detectors on a text: what they find and the text redacted (nothing is saved)",
      body: body(DlpTestBody),
      responses: returns.ok(DlpTestResultSchema),
    },
    async (c, { orgId }, userId) => {
      const membership = await requirePermission(db, userId, orgId, "read");
      if (!canAccessGovernance(membership)) {
        throw new ForbiddenError("Only administrators see the workspace's governance", "guardrails.forbidden");
      }
      const { text, dlp } = c.req.valid("json");
      const current = (await getGuardrailsConfig(db, orgId)).dlp;
      const merged = {
        mode: dlp?.mode ?? current.mode,
        detectors: { ...current.detectors, ...definedOf(dlp?.detectors) },
        customTerms: dlp?.customTerms ?? current.customTerms,
        scope: dlp?.scope ?? current.scope,
      };
      // Off still shows what it would find: the tester is how a person tries the detectors before turning them on.
      const result = scanDlpText(text, merged.mode === "off" ? { ...merged, mode: "redact" } : merged);
      return c.json(result, 200);
    },
  );

  workspace.get(
    "/governance/data-foundation",
    {
      summary: "The 15 Data Foundation protocols against the workspace now: each one's status and facts",
      responses: returns.ok(DataFoundationSchema),
    },
    async (c, { orgId }, userId) => c.json(await getDataFoundation(db, userId, orgId), 200),
  );

  workspace.get(
    "/governance/data-catalog",
    {
      summary: "The workspace's data sources (shared connections and databases), each with its catalog entry",
      responses: returns.object({ sources: z.array(DataSourceSchema) }),
    },
    async (c, { orgId }, userId) => c.json({ sources: await listDataSources(db, userId, orgId) }, 200),
  );

  workspace.put(
    "/governance/data-catalog/{kind}/{sourceId}",
    {
      summary: "Catalog one source: domain, responsible person, classification, dictionary and retention (admins)",
      params: SourceParams,
      body: body(DataCatalogPatchSchema),
      responses: returns.ok(DataCatalogEntrySchema),
    },
    async (c, { orgId, kind, sourceId }, userId) =>
      c.json(await setDataCatalogEntry(db, userId, orgId, kind, sourceId, c.req.valid("json")), 200),
  );

  return app;
}

/** The detectors a patch sets (an absent one keeps the saved value). */
function definedOf<T extends object>(o: T | undefined): Partial<T> {
  if (!o) return {};
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
