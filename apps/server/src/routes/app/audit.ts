import type { schema } from "@dougbot/db";
import {
  AUDIT_INTEGRITY_RECENT,
  AUDIT_PAGE_MAX,
  AUDIT_QUERY_MAX,
  auditSigningKey,
  exportAudit,
  listAudit,
  requirePermission,
  verifyAuditChain,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, errors, organizationRoutes, returns, scalar } from "./context";

const tags = ["Audit"];

const ActorType = z.enum(["person", "agent", "system", "routine"]);
const Outcome = z.enum(["done", "failed", "refused", "pending"]);
type AuditOutcome = schema.AuditOutcome;

const AuditRow = z
  .object({
    id: scalar.text,
    at: scalar.text,
    actor: z.object({
      type: ActorType,
      id: scalar.nullableText,
      name: described.nullableText("Null when the agent or person was removed."),
    }),
    action: described.text("`tool.call` for an agent's tool call; e.g. `approval.approved`."),
    target: z.object({ type: scalar.text, id: scalar.nullableText }),
    details: z.record(scalar.text, z.unknown()).openapi({
      description:
        "A tool call's: `kind`, `connector`, `title`, `behind` (`person`, `routine`, `unattended`), `routine`, `input` (secrets masked, cut), `reason`, `approvalId`, `secretRequestId`.",
    }),
    runId: scalar.nullableText,
    channelId: scalar.nullableText,
    channel: z
      .object({ id: scalar.text, name: scalar.text, kind: z.enum(["channel", "dm", "task", "file"]) })
      .nullable()
      .openapi({ description: "Where it happened; null without a conversation or when it was deleted." }),
    onBehalfOf: z
      .object({ id: scalar.text, name: scalar.nullableText })
      .nullable()
      .openapi({ description: "The person behind the agent's run." }),
    outcome: Outcome.nullable().openapi({ description: "A tool call's ending; null for the rest." }),
    approval: z
      .object({
        id: scalar.text,
        status: scalar.text,
        decidedBy: z.object({ id: scalar.text, name: scalar.nullableText }).nullable(),
      })
      .nullable()
      .openapi({ description: "The approval the call waited for or ran after, as it stands now." }),
    secret: z
      .object({ id: scalar.text, status: z.enum(["pending", "delivered", "declined", "expired", "canceled"]) })
      .nullable()
      .openapi({ description: "The secret the call waited for (`request_secret`), as it stands now." }),
    seq: described.nullableInteger(
      "Its place in the workspace's hash chain (docs/adr/doug-0152); null before the chain.",
    ),
    hash: described.nullableText("Hex SHA-256 of the row and the hash before it."),
    operationId: described.nullableText("The bulk operation it belongs to."),
    operation: z.object({ kind: scalar.text, summary: scalar.text, count: scalar.integer }).nullable().openapi({
      description: "An `audit.operation` line: what it was and how many rows it holds (`?operation=<id>`).",
    }),
    cause: z
      .object({
        type: z.enum(["message", "approval", "routine", "run", "job", "sync", "request"]),
        id: scalar.nullableText,
      })
      .nullable()
      .openapi({ description: "What set it off." }),
    annotations: z
      .array(z.object({ id: scalar.text, at: scalar.text, note: scalar.text, key: scalar.nullableText }))
      .openapi({ description: "Corrections appended later that cover this row." }),
  })
  .openapi("AuditRow");

const AuditIntegrity = z
  .object({
    ok: scalar.boolean,
    checked: scalar.integer,
    fromSeq: described.integer("Where the walk began: 1 for the whole chain, later for the latest rows alone."),
    headSeq: scalar.integer,
    headHash: scalar.nullableText,
    firstBreak: z
      .object({ seq: scalar.integer, why: z.enum(["missing", "prev_hash", "hash"]) })
      .optional()
      .openapi({ description: "The first place where the chain doesn't hold: a row missing, or one changed." }),
    checkpoints: z.array(z.object({ seq: scalar.integer, ok: scalar.boolean, signedAt: scalar.text })),
    unchained: described.integer("Rows not chained yet; the next hourly pass chains them."),
    publicKey: described.nullableText("The server's Ed25519 key (PEM) the checkpoints are signed with."),
  })
  .openapi("AuditIntegrity");

/** The filters of the log and of its export (docs/adr/doug-0136-guardrails-and-governance.md adds the last four). */
const AuditFilterQuery = z.object({
  actorType: ActorType.optional(),
  actorId: z.string().min(1).max(200).optional(),
  via: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .openapi({ description: "An agent's id: what it did, and what people applied from its cards." }),
  outcome: z
    .string()
    .regex(/^(done|failed|refused|pending)(,(done|failed|refused|pending))*$/)
    .optional()
    .openapi({ description: "One ending or several, comma-separated (`refused,failed`)." }),
  waiting: z
    .enum(["true", "false"])
    .optional()
    .openapi({ description: "`true`: only calls whose approval or secret nobody has answered yet." }),
  kind: z.enum(["tool", "change"]).optional(),
  q: z
    .string()
    .max(AUDIT_QUERY_MAX)
    .optional()
    .openapi({ description: "Words in the action, the target, or the title, reason, refusal or connector shown." }),
  from: z.string().max(40).optional().openapi({ description: "Rows at or after this ISO date or moment." }),
  to: z
    .string()
    .max(40)
    .optional()
    .openapi({ description: "Rows at or before this moment; a bare date takes the whole day (UTC)." }),
  guardrailsOnly: z
    .enum(["true", "false"])
    .optional()
    .openapi({ description: "`true`: only what guardrails stopped or changed." }),
  configOnly: z
    .enum(["true", "false"])
    .optional()
    .openapi({ description: "`true`: only workspace, agent, access, connector and governance configuration changes." }),
});

/** The org's audit log: what people changed and what agents did. Admins only (`configure`). */
export function auditRoutes(deps: AppDeps) {
  const { db } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/audit",
    {
      summary: "The audit log, newest first: agents' tool calls and people's changes (admins)",
      query: AuditFilterQuery.extend({
        before: described.optionalUuid("`next` from the previous page."),
        operation: described.optionalUuid(
          "A bulk operation's id: its rows, unfolded (otherwise one line stands for it).",
        ),
        limit: z.coerce.number().int().min(1).max(AUDIT_PAGE_MAX).optional(),
      }),
      responses: returns.ok(z.object({ rows: z.array(AuditRow), next: scalar.nullableText }).openapi("AuditPage")),
    },
    async (c, { orgId }, userId) => c.json(await listAudit(db, userId, orgId, filterOf(c.req.valid("query"))), 200),
  );

  workspace.get(
    "/audit/export",
    {
      summary: "The audit log as a CSV or JSON file, newest first, with the same filters and what the reader is shown",
      query: AuditFilterQuery.extend({ format: z.enum(["csv", "json"]).default("csv") }),
      responses: {
        200: {
          description:
            "The file (`Content-Disposition: attachment`); a CSV cell that would read as a formula starts with `'`.",
          content: {
            "text/csv": { schema: scalar.text },
            "application/json": {
              schema: z.object({ exportedAt: scalar.text, count: scalar.integer, rows: z.array(AuditRow) }),
            },
          },
        },
        ...errors,
      },
    },
    async (c, { orgId }, userId) => {
      const { format, ...query } = c.req.valid("query");
      const file = await exportAudit(db, userId, orgId, filterOf(query), format);
      return c.body(file.body, 200, {
        "Content-Type": file.contentType,
        "Content-Disposition": `attachment; filename="${file.filename}"`,
        "Cache-Control": "no-store",
      });
    },
  );

  workspace.get(
    "/audit/integrity",
    {
      summary: "Whether the workspace's audit trail is whole: its hash chain walked and its signed checkpoints checked",
      query: z.object({
        fromSeq: z.coerce.number().int().min(1).optional(),
        toSeq: z.coerce.number().int().min(1).optional(),
        full: z
          .enum(["true", "false"])
          .optional()
          .openapi({ description: "The whole chain; without it, the latest rows alone (`AUDIT_INTEGRITY_RECENT`)." }),
      }),
      responses: returns.ok(AuditIntegrity),
    },
    async (c, { orgId }, userId) => {
      // Who may read the trail may check it (docs/adr/doug-0152-auditable-ai-governance.md).
      await requirePermission(db, userId, orgId, "view_audit");
      const keyWrapper = deps.adapters.keyWrapper;
      const key = await auditSigningKey(db, {
        keyWrapper,
        keyWrappers: [keyWrapper, ...deps.adapters.legacyKeyWrappers],
      });
      // Bounded unless the whole chain is asked for (doug-0152): a click never walks a long trail at once.
      const { full, ...range } = c.req.valid("query");
      const recent = full === "true" ? undefined : AUDIT_INTEGRITY_RECENT;
      return c.json(await verifyAuditChain(db, orgId, { ...range, recent }, { publicKey: key.publicKey }), 200);
    },
  );

  return app;
}

/** The query's words as `listAudit`'s filter. */
function filterOf<Q extends z.infer<typeof AuditFilterQuery>>(query: Q) {
  const { outcome, waiting, guardrailsOnly, configOnly, ...rest } = query;
  return {
    ...rest,
    outcome: outcome?.split(",") as AuditOutcome[] | undefined,
    waiting: waiting === "true",
    guardrailsOnly: guardrailsOnly === "true",
    configOnly: configOnly === "true",
  };
}
