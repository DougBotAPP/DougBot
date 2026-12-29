import {
  and,
  type Database,
  desc,
  type Executor,
  eq,
  escapeLike,
  gte,
  inArray,
  like,
  lt,
  lte,
  ne,
  notInArray,
  or,
  type SQL,
  schema,
  sql,
} from "@dougbot/db";
import type { AuditActorType, AuditQuery, AuditRow } from "@dougbot/ui/app-api";
import { recordAudit } from "./audit";
import { actingFor, annotationCovers, auditAnnotations } from "./audit-chain";
import type { RunAuthority } from "./authority";
import { readableChannelIds } from "./channels";
import { othersLabel } from "./connectors/personal";
import { serverUrlShown } from "./connectors/presets";
import { spreadsheetCsv } from "./csv";
import { cutText } from "./format";
import { can, type Membership, requirePermission } from "./organizations";
import { MAKE_KEY_TOOL, REQUEST_SECRET_TOOL } from "./secrets";
import { taskSeenSql } from "./task-access";
import { redactCredentials as masked } from "./tool-detail";
import type { ToolOutput } from "./tools/types";
import { userNamesOf } from "./user-names";
import { UUID } from "./uuid";
import { wikiPageVisibleSql } from "./wiki-links";

export { csvCell } from "./csv";

const { auditLog, agents, approvals, channels, issues, routines, secretRequests, wikiPages } = schema;

/**
 * The audit of what agents do: every tool call that matters, written by the
 * Tool Gateway on every brain as one `tool.call` row in `audit_log` (with the
 * run, its conversation, the person behind it and how it ended), next to what
 * people change. Admins read it all (`listAudit`).
 */

export const TOOL_CALL = "tool.call";

// `contact`: a Vault contact's fields are personal data, kept out of audit rows (ADR 0144).
const SECRET_KEY =
  /pass(word|wd|phrase)?$|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|^contact$/i;
const MAX_STRING = 500;
const MAX_ITEMS = 20;
const MAX_DEPTH = 4;
const MAX_INPUT = 4000;

/**
 * A call's input as the audit keeps it: values under secret-looking keys
 * dropped, credentials masked in every string, long strings and lists cut.
 * Enough to tell what the agent did (to whom, which repository, what title),
 * never a key someone could use.
 */
export function auditInput(input: Record<string, unknown>, omitName?: string | null): Record<string, unknown> {
  const shown = (text: string) => (omitName ? text.replaceAll(omitName, "the secret") : text);
  const clean = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") {
      const text = masked(shown(value));
      return text.length > MAX_STRING ? `${cutText(text, MAX_STRING)}…` : text;
    }
    if (value === null || typeof value !== "object") return value;
    if (depth >= MAX_DEPTH) return "…";
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ITEMS).map((v) => clean(v, depth + 1));
      return value.length > MAX_ITEMS ? [...items, `… ${value.length - MAX_ITEMS} more`] : items;
    }
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        shown(k),
        SECRET_KEY.test(k) ? "***" : clean(v, depth + 1),
      ]),
    );
  };
  const out = clean(input, 0) as Record<string, unknown>;
  const text = JSON.stringify(out);
  return text.length > MAX_INPUT ? { cut: `${cutText(text, MAX_INPUT)}…` } : out;
}

/**
 * Which calls the audit keeps. Every refusal and failure; of the rest, what
 * changes or sends something, a connected app's reads (someone's data), and
 * the computer's commands. Not looking around inside the workspace (search,
 * reading a channel), a directory's search (but one listing a person's own
 * connection's tools) or `pass`: they would bury the rest.
 */
export function auditsCall(
  kind: string,
  tool: { connectionId?: string | null; ownerUserId?: string },
  outcome: schema.AuditOutcome,
): boolean {
  // Its row is what hides its result from a run's other readers (`othersPersonalTools`).
  if (kind === "directory") return Boolean(tool.ownerUserId);
  if (outcome === "refused" || outcome === "failed") return true;
  if (kind === "read") return Boolean(tool.connectionId);
  return kind !== "pass" && kind !== "self" && kind !== "here";
}

const MAX_TITLE = 200;

/** The call in words, as its approval card says it ("Sentry: List issues"); null when the tool has none. */
export function callTitle(
  tool: { describe?: (input: Record<string, unknown>) => { title: string } },
  input: Record<string, unknown>,
): string | null {
  try {
    return tool.describe?.(input).title ?? null;
  } catch {
    return null;
  }
}

/** The task or wiki page a call wrote, so the audit shows its title only to who sees it. */
export type ToolCallSubject = { type: "issue" | "wiki_page"; id: string };

export function callSubject(output: ToolOutput): ToolCallSubject | null {
  const issue = (output.data?.issue as { id?: unknown } | undefined)?.id;
  if (typeof issue === "string") return { type: "issue", id: issue };
  const page = output.data?.wikiPageId;
  return typeof page === "string" ? { type: "wiki_page", id: page } : null;
}

/** One tool call an agent made (see `auditsCall`). Never fails the call. */
export async function recordToolCall(
  db: Executor,
  call: {
    orgId: string;
    agentId: string;
    runId: string | null;
    channelId: string | null;
    authority: RunAuthority | null;
    tool: string;
    /** `toolKind`'s kind (`external`, `internal`, `computer`…). */
    kind: string;
    connector?: string | null;
    /** `callTitle`, or an approval's title. */
    title?: string | null;
    input: Record<string, unknown>;
    outcome: schema.AuditOutcome;
    /** Why it was refused or failed, or the agent's `why` for an approval. */
    reason?: string | null;
    /** The Tool Gateway's own refusal, as a word the apps say (`data.refusal`): `reason` is the agent's English. */
    refusal?: string | null;
    approvalId?: string | null;
    /** A call waiting for a person's secret (`request_secret`): the request. */
    secretRequestId?: string | null;
    /** A call that ran without asking under "Aprovar sempre": its rules (`approval_rules`). */
    approvalRules?: string[] | null;
    /** A call that ran without asking under a yes said in words in its conversation (`approval_grants`). */
    approvalGrants?: string[] | null;
    /** A call that ran without the card its tool would open, because its agent never asks (ADR 0173). */
    unasked?: boolean;
    about?: ToolCallSubject | null;
    /** A call in a person's own connection: that person, the only one whose audit log shows what it asked. */
    personalOf?: string | null;
    /** The cataloged data source it read or wrote (lineage, docs/adr/doug-0152-data-foundation.md): ids and words. */
    data?: Record<string, unknown> | null;
  },
) {
  // A secret's variable-style name is the agent's own: people read its label (the call's title), never this.
  const { name: secretName, ...rest } = call.input;
  const named = call.tool === REQUEST_SECRET_TOOL || call.tool === MAKE_KEY_TOOL;
  const asked = named && typeof secretName === "string" && secretName ? secretName : null;
  const unnamed = (text: string) => (asked ? text.replaceAll(asked, "the secret") : text);
  const reason = call.reason && unnamed(call.reason);
  await recordAudit(db, {
    orgId: call.orgId,
    actor: { type: "agent", id: call.agentId },
    action: TOOL_CALL,
    target: { type: "tool", id: call.tool },
    details: {
      kind: call.kind,
      ...(call.connector ? { connector: call.connector } : {}),
      ...(call.title ? { title: cutText(masked(unnamed(call.title)), MAX_TITLE) } : {}),
      behind: call.authority?.kind ?? null,
      ...(call.authority?.kind === "routine" && call.authority.brief
        ? { routine: { id: call.authority.brief.routineId, name: call.authority.brief.name } }
        : {}),
      input: auditInput(asked ? rest : call.input, asked),
      ...(reason ? { reason: cutText(masked(reason), MAX_STRING) } : {}),
      ...(call.refusal ? { refusal: call.refusal } : {}),
      ...(call.approvalId ? { approvalId: call.approvalId } : {}),
      ...(call.secretRequestId ? { secretRequestId: call.secretRequestId } : {}),
      ...(call.approvalRules?.length ? { approvalRules: call.approvalRules } : {}),
      ...(call.approvalGrants?.length ? { approvalGrants: call.approvalGrants } : {}),
      ...(call.unasked ? { approvalsLevel: "never" } : {}),
      ...(call.about ? { about: call.about } : {}),
      ...(call.personalOf ? { personalOf: call.personalOf } : {}),
      ...(call.data ? { data: call.data } : {}),
    },
    runId: call.runId,
    channelId: call.channelId,
    onBehalfOfUserId: call.authority?.personId ?? null,
    outcome: call.outcome,
  }).catch(() => {});
}

// ── Reading it ────────────────────────────────────────────────────────────

/**
 * The tools of someone else's own connection a run called (`personalOf` other than `actorId`): a run's steps keep
 * their name only, as this log keeps only that the call happened.
 */
export async function othersPersonalTools(db: Database, orgId: string, runId: string, actorId: string) {
  const rows = await db
    .selectDistinct({ tool: auditLog.targetId })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.orgId, orgId),
        eq(auditLog.runId, runId),
        eq(auditLog.action, TOOL_CALL),
        sql`${auditLog.details} ->> 'personalOf' <> ${actorId}`,
      ),
    );
  return new Set(rows.flatMap((r) => (r.tool ? [r.tool] : [])));
}

/**
 * Rows a tool writes about itself while the gateway records the same call (`tool.call`): the reader leaves
 * them out so one action is one row. They stay in the table for whoever reads it raw.
 */
const TOOL_CALL_ECHOES = [
  "message.posted_elsewhere",
  "message.sent_dm",
  "secret.requested",
  "desktop.app_opened",
  "desktop.file_opened",
];
/** A mailbox tool's own rows (`mail.sent`, `mail.archive`…), echoes too. */
const MAIL_ECHO = "mail.%";

export type { AuditActorType, AuditRow } from "@dougbot/ui/app-api";
export interface AuditFilter extends AuditQuery {
  /** Rows older than this id (ids grow with time): the next page. */
  before?: string;
  limit?: number;
}

export const AUDIT_PAGE = 50;
export const AUDIT_PAGE_MAX = 200;
/** The longest search `listAudit` takes (`AuditFilter.q`); longer is cut. */
export const AUDIT_QUERY_MAX = 200;

/** Actions that are guardrails' own business besides refusals (`AuditFilter.guardrailsOnly`). */
const GUARDRAIL_ACTIONS = [
  "approval.denied",
  "agent.approval_rule_removed",
  "organization.approvals_level",
  "organization.usage_caps",
  "organization.purchase_limit",
  "organization.separate_operation",
];
/** The details a search reads (`AuditFilter.q`), as the reader is shown them. */
const SEARCHED_DETAILS = ["title", "reason", "refusal", "connector"] as const;

const searchOf = (q: string | undefined) => q && cutText(q.trim(), AUDIT_QUERY_MAX).trimEnd();

/** A moment from a filter's string, or null when it isn't one; `endOfDay`: a bare date reaches the next midnight. */
function momentOf(value: string | undefined, endOfDay: boolean): { at: Date; before: boolean } | null {
  if (!value?.trim()) return null;
  const text = value.trim();
  const bareDate = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const at = new Date(bareDate ? `${text}T00:00:00.000Z` : text);
  if (Number.isNaN(at.getTime()) || (bareDate && !at.toISOString().startsWith(text))) return null;
  if (bareDate && endOfDay) return { at: new Date(at.getTime() + 86_400_000), before: true };
  return { at, before: false };
}

/** The search in SQL: the action and target always, the details only where no one else's own connection holds them. */
function searchSql(q: string, actorId: string): SQL {
  const pattern = `%${escapeLike(q)}%`;
  const on = (column: SQL) => sql`${column} ilike ${pattern}`;
  return or(
    on(sql`${auditLog.action}`),
    on(sql`coalesce(${auditLog.targetId}, '')`),
    and(
      sql`coalesce(${auditLog.details}->>'personalOf', ${actorId}) = ${actorId}`,
      or(...SEARCHED_DETAILS.map((k) => on(sql`coalesce(${auditLog.details}->>${k}, '')`))),
    ),
  ) as SQL;
}

/** Whether what this reader is shown of a row holds the search (the SQL only narrows: this decides). */
function matchesShown(row: AuditRow, q: string): boolean {
  const wanted = q.toLowerCase();
  const has = (v: unknown) => typeof v === "string" && v.toLowerCase().includes(wanted);
  return has(row.action) || has(row.target.id) || SEARCHED_DETAILS.some((k) => has(row.details[k]));
}

const guardrailSql = () =>
  or(
    eq(auditLog.outcome, "refused"),
    like(auditLog.action, "guardrail.%"),
    like(auditLog.action, "guardrails.%"),
    inArray(auditLog.action, GUARDRAIL_ACTIONS),
    sql`(${auditLog.details}->>'refusal') is not null`,
  );

/** Action prefixes for workspace, agent, access, connector, computer and governance configuration changes. */
const CONFIG_ACTION_PREFIXES = [
  "org.%",
  "organization.%",
  "guardrail.%",
  "guardrails.%",
  "usage.%",
  "agent.%",
  "role.%",
  "access_review.%",
  "memory_review%",
  "account.%",
  "ai_account.%",
  "credential.%",
  "connector.%",
  "database.%",
  "mail_account.%",
  "machine.%",
  "sandbox.%",
  "storage.%",
  "fixed_ip.%",
  "house_ai.%",
  "wallet.%",
  "live_voice.%",
  "right_hand_approvals.%",
  "approval_cover.%",
  "github_app.%",
  "webhook.%",
  "browser_profile.%",
  "sector.%",
  "group.%",
  "invitation.%",
  "invite_link.%",
] as const;

/** Individual config-change actions under areas that also record regular operational activity. */
const CONFIG_EXTRA_ACTIONS = [
  "member.role_changed",
  "member.roles_changed",
  "channel.permissions_changed",
  "channel.policies_updated",
  "meeting.settings_updated",
  "meeting.rules_updated",
  "meeting.auto_join_set",
  "phone.engine_changed",
  "phone.line_saved",
  "phone.line_removed",
  "whatsapp.brain_changed",
  "whatsapp.group_config_set",
  "whatsapp.group_dlp",
  "apps.connected",
  "apps.disconnected",
  "apps.scopes_changed",
  "apps.created",
  "apps.updated",
  "apps.token_created",
  "apps.token_revoked",
  "device.updated",
  "device.phone_updated",
  "device.phone_forgotten",
] as const;

/** Runtime detections and execution events under config prefixes that are not configuration changes. */
const CONFIG_EXCLUDED_ACTIONS = [
  "guardrails.dlp_detected",
  "guardrail.prompt_injection",
  "usage.continued",
  "machine.exec",
  "machine.task_started",
  "machine.task_canceled",
  "agent.merged_without_asking",
  "agent.mission_command_approval",
  "browser_profile.control",
] as const;

const configChangesSql = () =>
  and(
    ne(auditLog.action, TOOL_CALL),
    notInArray(auditLog.action, [...CONFIG_EXCLUDED_ACTIONS]),
    or(
      ...CONFIG_ACTION_PREFIXES.map((prefix) => like(auditLog.action, prefix)),
      inArray(auditLog.action, [...CONFIG_EXTRA_ACTIONS]),
    ),
  );

/** Tools whose input names a task or a wiki page. */
const CONTENT_TOOLS = /^(create_issue|update_issue|comment_issue|create_wiki_page|update_wiki_page|link_to_wiki)$/;

type AuditLogRow = typeof auditLog.$inferSelect;

/** The task or wiki page a row is about, when it says. */
function subjectOf(r: AuditLogRow): ToolCallSubject | null {
  if (r.action === TOOL_CALL) return (r.details.about as ToolCallSubject | undefined) ?? null;
  return r.targetId && (r.targetType === "issue" || r.targetType === "wiki_page")
    ? { type: r.targetType, id: r.targetId }
    : null;
}

/**
 * The rows that keep their title from this reader (ADR 0151). Administrators see everything; `view_audit` given to
 * anyone else shows a task's or a page's title only to who sees it. A tool call that doesn't say what it wrote (from
 * before it did, or one that failed) goes by its conversation: who doesn't read it doesn't get what was typed there.
 */
async function hiddenFrom(db: Database, membership: Membership, orgId: string, userId: string, rows: AuditLogRow[]) {
  const hidden = new Set<string>();
  if (can(membership, "administrator")) return hidden;
  const subjects = rows.map((r) => [r, subjectOf(r)] as const);
  const ids = (type: ToolCallSubject["type"]) => [
    ...new Set(subjects.flatMap(([, s]) => (s?.type === type && UUID.test(s.id) ? [s.id] : []))),
  ];
  const issueIds = ids("issue"),
    pageIds = ids("wiki_page");
  const needsChannel = (r: AuditLogRow) => r.action === TOOL_CALL && CONTENT_TOOLS.test(r.targetId ?? "");
  const places = subjects.flatMap(([r, s]) => (!s && needsChannel(r) && r.channelId ? [r.channelId] : []));
  const [tasks, pages, read] = await Promise.all([
    issueIds.length
      ? db
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(
              eq(issues.orgId, orgId),
              inArray(issues.id, issueIds),
              taskSeenSql("issues", sql`${userId}::text`, { notAdmin: true }),
            ),
          )
      : [],
    pageIds.length
      ? db
          .select({ id: wikiPages.id })
          .from(wikiPages)
          .where(and(eq(wikiPages.orgId, orgId), inArray(wikiPages.id, pageIds), wikiPageVisibleSql(userId)))
      : [],
    auditChannelsShown(db, membership, orgId, userId, places),
  ]);
  const seen = new Map([
    ["issue", new Set(tasks.map((r) => r.id))],
    ["wiki_page", new Set(pages.map((r) => r.id))],
  ]);
  for (const [r, s] of subjects) {
    if (s ? !seen.get(s.type)?.has(s.id) : needsChannel(r) && !(r.channelId && read?.has(r.channelId)))
      hidden.add(r.id);
  }
  return hidden;
}

/**
 * The conversations whose words this reader is shown in the trail, of `channelIds`: every one for an administrator
 * (null), else those they read and the public channels, as `hiddenFrom` decides for a tool call (ADR 0151). The
 * evidence pack's approvals go by it too (docs/adr/doug-0152-auditable-ai-governance.md).
 */
export async function auditChannelsShown(
  db: Database,
  membership: Membership,
  orgId: string,
  userId: string,
  channelIds: readonly string[],
): Promise<Set<string> | null> {
  if (can(membership, "administrator")) return null;
  const places = [...new Set(channelIds)];
  if (!places.length) return new Set();
  const [read, open] = await Promise.all([
    readableChannelIds(db, orgId, userId, places),
    db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.orgId, orgId),
          inArray(channels.id, places),
          eq(channels.kind, "channel"),
          eq(channels.visibility, "public"),
        ),
      ),
  ]);
  return new Set([...read, ...open.map((c) => c.id)]);
}

/** Rows that carry a custom server's address: `view_audit` is not `manage_connectors`, so it leaves as its origin. */
const CUSTOM_SERVER_ACTIONS: readonly string[] = ["connector.custom_connected", "connector.custom_reconnected"];

/**
 * What a line about someone else's own connection (`personalOf`) keeps for anyone else: its name as others read it
 * (written so, `auditLabel`) and what a save says of the team's, never its tools, their levels or descriptions.
 */
const OTHERS_KEEP: readonly string[] = [
  ...["label", "connection", "from", "to", "level", "connector", "connectionId", "personal", "agentId"],
  ...["all", "connectors", "scopes", "allow", "deny"],
];
const othersOwn = (details: Record<string, unknown>, actorId: string) =>
  typeof details.personalOf === "string" && details.personalOf !== actorId
    ? Object.fromEntries(Object.entries(details).filter(([k]) => OTHERS_KEEP.includes(k)))
    : details;

/**
 * The org's audit log, newest first, for admins (`configure`): what people
 * changed and what agents did, with names (an agent or person since removed
 * keeps its id and a null name).
 */
export async function listAudit(
  db: Database,
  actorId: string,
  orgId: string,
  filter: AuditFilter = {},
  options: { recordRead?: boolean } = {},
): Promise<{ rows: AuditRow[]; next: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? AUDIT_PAGE, 1), AUDIT_PAGE_MAX);
  return readAuditPage(db, actorId, orgId, filter, limit, options.recordRead !== false);
}

async function readAuditPage(
  db: Database,
  actorId: string,
  orgId: string,
  filter: AuditFilter,
  limit: number,
  recordRead: boolean,
) {
  const membership = await requirePermission(db, actorId, orgId, "view_audit");
  const q = searchOf(filter.q);
  const from = momentOf(filter.from, false);
  const to = momentOf(filter.to, true);
  const found = await db
    .select()
    .from(auditLog)
    .where(
      and(
        eq(auditLog.orgId, orgId),
        filter.actorType ? eq(auditLog.actorType, filter.actorType) : undefined,
        filter.actorId ? eq(auditLog.actorId, filter.actorId) : undefined,
        filter.via
          ? or(
              and(eq(auditLog.actorType, "agent"), eq(auditLog.actorId, filter.via)),
              sql`${auditLog.details}->>'via' = ${filter.via}`,
            )
          : undefined,
        filter.outcome?.length ? inArray(auditLog.outcome, filter.outcome) : undefined,
        filter.waiting
          ? and(
              eq(auditLog.outcome, "pending"),
              sql`(lower(${auditLog.details}->>'approvalId') in (
                select ${approvals.id}::text from ${approvals} where ${approvals.orgId} = ${orgId} and ${approvals.status} = 'pending')
                or lower(${auditLog.details}->>'secretRequestId') in (
                select ${secretRequests.id}::text from ${secretRequests} where ${secretRequests.orgId} = ${orgId} and ${secretRequests.status} = 'pending'))`,
            )
          : undefined,
        sql`not (${auditLog.actorType} = 'agent' and (${inArray(auditLog.action, TOOL_CALL_ECHOES)}
          or ${auditLog.action} like ${MAIL_ECHO}))`,
        filter.operation
          ? eq(auditLog.operationId, filter.operation)
          : sql`(${auditLog.operationId} is null or ${auditLog.action} = 'audit.operation')`,
        filter.kind === "tool" ? eq(auditLog.action, TOOL_CALL) : undefined,
        filter.kind === "change" ? ne(auditLog.action, TOOL_CALL) : undefined,
        filter.before ? lt(auditLog.id, filter.before) : undefined,
        from ? gte(auditLog.createdAt, from.at) : undefined,
        to ? (to.before ? lt(auditLog.createdAt, to.at) : lte(auditLog.createdAt, to.at)) : undefined,
        filter.guardrailsOnly ? guardrailSql() : undefined,
        filter.configOnly ? configChangesSql() : undefined,
        q ? searchSql(q, actorId) : undefined,
      ),
    )
    .orderBy(desc(auditLog.id))
    .limit(limit + 1);
  const page = found.slice(0, limit);
  const rows = await auditRowsShown(db, membership, actorId, orgId, page);
  // Reading the trail is on the trail (ADR doug-0152): every page past the first, once per page.
  if (filter.before && recordRead) {
    await recordAudit(db, {
      orgId,
      ...actingFor(actorId),
      action: "audit.read",
      target: { type: "audit_log", id: null },
      details: { filters: filtersShown(filter), count: rows.length },
    });
  }
  return {
    // A page can come back shorter than `limit` when a search matched only what this reader isn't shown; `next`
    // still follows the rows read, so paging goes on past them.
    rows: q ? rows.filter((r) => matchesShown(r, q)) : rows,
    next: found.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

/**
 * Audit rows as one reader is shown them: names, hidden titles (ADR 0151), someone else's own connection
 * (`othersOwn`), masked inputs and server addresses. The one way rows leave the trail for a person, shared by
 * `listAudit`, the evidence pack's histories and an AI system card's history (docs/adr/doug-0152-auditable-ai-governance.md).
 * `membership` is the reader's, already checked for `view_audit` (or the governance reader's right).
 */
export async function auditRowsShown(
  db: Database,
  membership: Membership,
  actorId: string,
  orgId: string,
  page: AuditLogRow[],
): Promise<AuditRow[]> {
  if (!page.length) return [];
  const hidden = await hiddenFrom(db, membership, orgId, actorId, page);
  // A call in someone else's personal connection keeps only that it happened, for admins too.
  for (const r of page)
    if (r.action === TOOL_CALL && typeof r.details.personalOf === "string" && r.details.personalOf !== actorId)
      hidden.add(r.id);

  const ref = (id: unknown) => (typeof id === "string" && UUID.test(id) ? id.toLowerCase() : null);
  const approvalOf = (r: AuditLogRow) => ref(r.details.approvalId);
  const secretOf = (r: AuditLogRow) => ref(r.details.secretRequestId);
  const actor = (type: AuditActorType) => (r: AuditLogRow) => (r.actorType === type ? ref(r.actorId) : null);
  async function lookup<T extends { id: string }>(
    key: (r: AuditLogRow) => string | null,
    query: (ids: string[]) => PromiseLike<T[]>,
  ) {
    const ids = [...new Set(page.map(key).filter((id): id is string => !!id))];
    const rows = ids.length ? await query(ids) : [];
    return new Map(rows.map((r) => [r.id, r]));
  }
  const [approvalById, secretById, channelById, agentById, routineById, annotations] = await Promise.all([
    lookup(approvalOf, (ids) =>
      db
        .select({ id: approvals.id, status: approvals.status, decidedBy: approvals.decidedByUserId })
        .from(approvals)
        .where(and(eq(approvals.orgId, orgId), inArray(approvals.id, ids))),
    ),
    lookup(secretOf, (ids) =>
      db
        .select({ id: secretRequests.id, status: secretRequests.status })
        .from(secretRequests)
        .where(and(eq(secretRequests.orgId, orgId), inArray(secretRequests.id, ids))),
    ),
    lookup(
      (r) => r.channelId,
      (ids) =>
        db
          .select({ id: channels.id, name: channels.name, kind: channels.kind })
          .from(channels)
          .where(and(eq(channels.orgId, orgId), inArray(channels.id, ids))),
    ),
    lookup(actor("agent"), (ids) =>
      db
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(and(eq(agents.orgId, orgId), inArray(agents.id, ids))),
    ),
    lookup(actor("routine"), (ids) =>
      db
        .select({ id: routines.id, name: routines.name })
        .from(routines)
        .where(and(eq(routines.orgId, orgId), inArray(routines.id, ids))),
    ),
    auditAnnotations(db, orgId),
  ]);
  const userName = await userNamesOf(db, [
    ...page.flatMap((r) => (r.actorType === "person" ? [r.actorId, r.onBehalfOfUserId] : [r.onBehalfOfUserId])),
    ...Array.from(approvalById.values(), (a) => a.decidedBy),
  ]);
  function nameOf(type: string, id: string | null) {
    if (!id) return null;
    if (type === "person") return userName.get(id) ?? null;
    const actors = type === "agent" ? agentById : type === "routine" ? routineById : null;
    return actors?.get(id.toLowerCase())?.name ?? null;
  }

  return page.map((r) => ({
    id: r.id,
    at: r.createdAt.toISOString(),
    actor: { type: r.actorType as AuditActorType, id: r.actorId, name: nameOf(r.actorType, r.actorId) },
    action: r.action,
    target: { type: r.targetType, id: r.targetId },
    // A tool call's input was cleaned when it was written; the rest (a server's address, a database's
    // host…) is cleaned here, as it leaves.
    details: hidden.has(r.id)
      ? r.action === TOOL_CALL
        ? { kind: r.details.kind, behind: r.details.behind, input: {} }
        : {}
      : r.action === TOOL_CALL
        ? r.details
        : auditInput(
            !CUSTOM_SERVER_ACTIONS.includes(r.action)
              ? othersOwn(r.details, actorId)
              : r.details.personal === true && r.actorId !== actorId
                ? // Someone else's own server: its address and account stay theirs, as on the lists.
                  {
                    ...r.details,
                    serverUrl: "",
                    account: null,
                    label: othersLabel(
                      String(r.details.label ?? ""),
                      typeof r.details.account === "string" ? r.details.account : null,
                    ),
                  }
                : typeof r.details.serverUrl === "string"
                  ? { ...r.details, serverUrl: serverUrlShown(r.details.serverUrl) }
                  : r.details,
          ),
    runId: r.runId,
    channelId: r.channelId,
    // Migration 0216 removed the retired forum kind from all rows.
    channel: (channelById.get(r.channelId ?? "") as AuditRow["channel"]) ?? null,
    onBehalfOf: r.onBehalfOfUserId ? { id: r.onBehalfOfUserId, name: userName.get(r.onBehalfOfUserId) ?? null } : null,
    outcome: r.outcome ?? null,
    approval: (() => {
      const a = approvalById.get(approvalOf(r) ?? "");
      if (!a) return null;
      return {
        id: a.id,
        status: a.status,
        decidedBy: a.decidedBy ? { id: a.decidedBy, name: userName.get(a.decidedBy) ?? null } : null,
      };
    })(),
    secret: secretById.get(secretOf(r) ?? "") ?? null,
    seq: r.seq ?? null,
    hash: r.hash ?? null,
    operationId: r.operationId ?? null,
    operation:
      r.action === "audit.operation"
        ? {
            kind: String(r.details.kind ?? ""),
            summary: String(r.details.summary ?? ""),
            count: Number(r.details.count ?? 0),
          }
        : null,
    cause: r.cause ?? null,
    annotations: annotations
      .filter((a) => a.id !== r.id && annotationCovers(a, r))
      .map((a) => ({ id: a.id, at: a.at, note: a.note, key: a.key })),
  }));
}

// ── Exporting it ──────────────────────────────────────────────────────────

/** The filters a read or an export was made with, as `audit.read` and `audit.exported` record them. */
function filtersShown(filter: AuditFilter): Record<string, unknown> {
  const { before: _before, limit: _limit, ...rest } = filter;
  return Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== false && v !== ""));
}

/** The most rows one export carries. */
export const AUDIT_EXPORT_MAX = 2000;
export type AuditExportFormat = "csv" | "json";

const CSV_HEADER = [
  "id",
  "at",
  "actor_type",
  "actor_id",
  "actor_name",
  "action",
  "target_type",
  "target_id",
  "outcome",
  "channel_name",
  "on_behalf_of",
  "refusal",
  "reason",
  "title",
  "seq",
  "hash",
  "operation_id",
  "cause",
  "annotations",
];

const detailText = (row: AuditRow, key: string) => {
  const v = row.details[key];
  return typeof v === "string" ? v : "";
};

/** Rows as the export's CSV (also the evidence pack's trail, docs/adr/doug-0152-auditable-ai-governance.md). */
export function auditCsv(rows: AuditRow[]): string {
  return spreadsheetCsv([
    CSV_HEADER,
    ...rows.map((r) => [
      r.id,
      r.at,
      r.actor.type,
      r.actor.id,
      r.actor.name,
      r.action,
      r.target.type,
      r.target.id,
      r.outcome,
      r.channel?.name,
      r.onBehalfOf ? (r.onBehalfOf.name ?? r.onBehalfOf.id) : "",
      detailText(r, "refusal"),
      detailText(r, "reason"),
      detailText(r, "title"),
      r.seq,
      r.hash,
      r.operationId,
      r.cause ? `${r.cause.type}:${r.cause.id ?? ""}` : "",
      r.annotations.map((a) => a.note).join(" | "),
    ]),
  ]);
}

/**
 * Up to `max` rows newest first, using the same reader as `listAudit` (so with its permission and masking), and
 * whether more were left out.
 */
export async function collectAudit(
  db: Database,
  actorId: string,
  orgId: string,
  filter: Omit<AuditFilter, "before" | "limit">,
  max: number,
): Promise<{ rows: AuditRow[]; truncated: boolean }> {
  const rows: AuditRow[] = [];
  let before: string | undefined;
  // A raw match can disappear after masking. Only a further visible match proves truncation.
  const limit = Math.min(AUDIT_EXPORT_MAX + 1, Math.max(AUDIT_PAGE_MAX, max + 1));
  do {
    const page = await readAuditPage(db, actorId, orgId, { ...filter, before }, limit, false);
    rows.push(...page.rows);
    before = page.next ?? undefined;
    if (rows.length > max || (before && rows.length === max && !searchOf(filter.q)))
      return { rows: rows.slice(0, max), truncated: true };
  } while (before);
  return { rows, truncated: false };
}

/**
 * The audit log as a file, newest first, at most `AUDIT_EXPORT_MAX` rows. Read with the same filters as `listAudit`, so
 * the file holds exactly what its reader is shown there: the same permission, hidden titles, others' own connections
 * and masked secrets.
 */
export async function exportAudit(
  db: Database,
  actorId: string,
  orgId: string,
  filter: Omit<AuditFilter, "before" | "limit"> = {},
  format: AuditExportFormat = "csv",
): Promise<{ filename: string; contentType: string; body: string }> {
  const { rows: kept } = await collectAudit(db, actorId, orgId, filter, AUDIT_EXPORT_MAX);
  const name = `audit-${orgId.slice(0, 8)}`;
  await recordAudit(db, {
    orgId,
    ...actingFor(actorId),
    action: "audit.exported",
    target: { type: "audit_log", id: null },
    details: { filters: filtersShown(filter), count: kept.length, format },
  });
  if (format === "json") {
    return {
      filename: `${name}.json`,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({ exportedAt: new Date().toISOString(), count: kept.length, rows: kept }, null, 2),
    };
  }
  return { filename: `${name}.csv`, contentType: "text/csv; charset=utf-8", body: auditCsv(kept) };
}
