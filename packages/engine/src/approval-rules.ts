import { and, asc, type Database, desc, type Executor, eq, inArray, isNull, schema, sql } from "@dougbot/db";
import { getAgent } from "./agents";
import { managesAgent, REACH_COLUMNS } from "./audience";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { requireChannelAccess } from "./channels";
import { composioToolkitOf } from "./connectors/presets";
import { ForbiddenError, NotFoundError } from "./errors";
import { SHEET_RULE_PREFIX, sheetRuleKind } from "./google-sheet-approval";
import { can, getMembership, type Membership, requirePermission } from "./organizations";

const { agents, approvalRules, connectorConnections, customTools, googleDocEdits, googleSlideEdits, routines, users } =
  schema;

/**
 * "Aprovar sempre" (docs/adr/0015): someone who decides an agent's approvals approves a kind of call for good, and
 * the Tool Gateway runs the next calls of that kind without asking. The kind is the agent, the connection, the
 * server's own tool name and, for a tool that runs other actions, each action (`''`: the tool itself); never the
 * params. A rule only skips the question: access, the run policy and the arguments' checks still decide first. A
 * command on the agent's computer has no connection: its tool is `COMMAND_RULE_TOOL` and its one action the command's
 * kind (`commandKind`: `gh issue create`), on every brain and wherever the agent works.
 */

/** The tool of a command rule (`approval_rules.tool`, no connection). Mirrored in `@dougbot/client` `lib/approval-words.ts`. */
export const COMMAND_RULE_TOOL = "command";

/** What "Aprovar sempre" covers on one approval (`approvals.approve_always`). */
export interface RememberedKind {
  tool: string;
  /** The wrapped actions; none: the tool itself. */
  actions: string[];
  /**
   * "Sempre nesta rotina": kept as this routine's own actions (`addRoutineOwnActions`, `actions` are their names),
   * never as a rule of the agent.
   */
  routineId?: string;
}

/** How many connected-app actions a routine may do on its own. */
export const MAX_OWN_ACTIONS = 20;
/** What `routines.own_actions` holds: a tool name or a Composio action's slug. */
export const OWN_ACTION_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * The action of an "Aprovar sempre leituras" rule (`ToolDefinition.sqlReads`): the prefix, then the call's other
 * arguments (`project_id=abc`). Mirrored in `@dougbot/client` `lib/approval-kind.ts`.
 */
export const SQL_READS = "sql-read:";

/**
 * The action of an "Aprovar sempre neste documento" rule (docs/adr/doug-0219-google-docs-edits.md): the prefix, then
 * the Google Doc's id. Mirrored in `@dougbot/client` `lib/approval-kind.ts`.
 */
export const DOCUMENT_RULE = "google-doc:";

/** The same for "Aprovar sempre nesta apresentação" (docs/adr/doug-0220-google-slides-edits.md): Google Slides' id. */
export const PRESENTATION_RULE = "google-slides:";
/** The prefixes of the rules kept by one Google file. */
export const PRESENTATION_IMAGE_RULE = "google-slides-images:";
const FILE_RULES = [DOCUMENT_RULE, PRESENTATION_RULE, PRESENTATION_IMAGE_RULE];

/** A SQL call's other arguments as one target (`project_id=abc · schema=public`): a rule covers only the same ones. */
export function sqlReadsTarget(input: Record<string, unknown>, sqlArg: string): string {
  return Object.keys(input)
    .filter((k) => k !== sqlArg)
    .sort()
    .map((k) => {
      const v = input[k];
      return `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`;
    })
    .join(" · ");
}

export interface RuleScope {
  orgId: string;
  agentId: string;
  /** Null: a command rule. */
  connectionId: string | null;
}

const actionsOf = (kind: RememberedKind) => (kind.actions.length > 0 ? kind.actions : [""]);

/** The stored kind of an approval, read safely; null when it wasn't offered. */
export function rememberedKindOf(value: unknown): RememberedKind | null {
  const v = value as Partial<RememberedKind> | null | undefined;
  if (!v || typeof v.tool !== "string" || !v.tool || !Array.isArray(v.actions)) return null;
  if (!v.actions.every((a) => typeof a === "string" && a)) return null;
  return { tool: v.tool, actions: v.actions, ...(typeof v.routineId === "string" ? { routineId: v.routineId } : {}) };
}

/** Whether `userId` decides an agent's approvals: its owner, or who holds `approve_actions`. */
export async function decidesAgentApprovals(
  db: Executor,
  orgId: string,
  userId: string,
  agentOwnerUserId: string | null,
): Promise<boolean> {
  return agentOwnerUserId === userId || can(await getMembership(db, userId, orgId), "approve_actions");
}

/** The ids of the rules that cover this call, or null when one is missing. Read fresh: a removed rule asks at once. */
export async function coveringRules(db: Executor, at: RuleScope, kind: RememberedKind): Promise<string[] | null> {
  const wanted = actionsOf(kind);
  const rows = await db
    .select({ id: approvalRules.id, action: approvalRules.action })
    .from(approvalRules)
    .where(
      and(
        eq(approvalRules.orgId, at.orgId),
        eq(approvalRules.agentId, at.agentId),
        at.connectionId ? eq(approvalRules.connectionId, at.connectionId) : isNull(approvalRules.connectionId),
        eq(approvalRules.tool, kind.tool),
        inArray(approvalRules.action, wanted),
      ),
    );
  const have = new Set(rows.map((r) => r.action));
  return wanted.every((a) => have.has(a)) ? rows.map((r) => r.id) : null;
}

/** Keeps a kind for good (in the decision's transaction); rules already there stay as they are. */
export async function addApprovalRules(tx: Executor, at: RuleScope, kind: RememberedKind, createdByUserId: string) {
  await tx
    .insert(approvalRules)
    .values(actionsOf(kind).map((action) => ({ ...at, tool: kind.tool, action, createdByUserId })))
    .onConflictDoNothing();
}

/**
 * "Sempre nesta rotina" (in the decision's transaction): these actions join the routine's own, and its runs do them
 * without asking (`ownJobCovers`). False when it can't: the routine is gone, moved to another agent or full. Undone
 * in the routine's settings. Locked, so two people approving at once both land.
 */
export async function addRoutineOwnActions(
  tx: Executor,
  at: { orgId: string; agentId: string; routineId: string },
  actions: readonly string[],
  actorId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ ownActions: routines.ownActions })
    .from(routines)
    .where(
      and(
        eq(routines.id, at.routineId),
        eq(routines.orgId, at.orgId),
        eq(routines.agentId, at.agentId),
        isNull(routines.deletedAt),
      ),
    )
    .for("update");
  if (!row) return false;
  const ownActions = [...new Set([...row.ownActions, ...actions])];
  if (ownActions.length > MAX_OWN_ACTIONS) return false;
  await tx.update(routines).set({ ownActions }).where(eq(routines.id, at.routineId));
  await recordAudit(tx, {
    orgId: at.orgId,
    ...actingFor(actorId),
    action: "routine.own_actions_added",
    target: { type: "routine", id: at.routineId },
    details: { before: row.ownActions, after: ownActions },
  });
  return true;
}

/** Who made the first of these rules, by name, for the quiet line of a call they let run; null when unknown. */
export async function rulesApprover(db: Executor, ruleIds: string[]): Promise<string | null> {
  if (ruleIds.length === 0) return null;
  const [row] = await db
    .select({ name: users.name })
    .from(approvalRules)
    .innerJoin(users, eq(users.id, approvalRules.createdByUserId))
    .where(inArray(approvalRules.id, ruleIds))
    .orderBy(asc(approvalRules.createdAt))
    .limit(1);
  return row?.name ?? null;
}

/** Who made a rule; null when unknown. */
export async function ruleMaker(db: Executor, ruleId: string): Promise<string | null> {
  const [row] = await db
    .select({ by: approvalRules.createdByUserId })
    .from(approvalRules)
    .where(eq(approvalRules.id, ruleId));
  return row?.by ?? null;
}

type GoogleRuleKind = "document" | "presentation" | "spreadsheets";
const googleRules = schema.googleFileEditRules;

function fileRuleIdentity(orgId: string, kind: typeof googleRules.$inferSelect.kind, fileId: string) {
  return and(eq(googleRules.orgId, orgId), eq(googleRules.kind, kind), eq(googleRules.fileId, fileId));
}

/** A Docs/Slides approval-card rule action (`google-doc:<id>` or `google-slides:<id>`) parsed into kind + fileId. */
export function googleFileRuleOfAction(
  action: string | undefined,
): { kind: "document" | "presentation"; fileId: string } | null {
  if (!action) return null;
  if (action.startsWith(DOCUMENT_RULE)) {
    const fileId = action.slice(DOCUMENT_RULE.length);
    return /^[A-Za-z0-9_-]{10,200}$/.test(fileId) ? { kind: "document", fileId } : null;
  }
  if (action.startsWith(PRESENTATION_RULE)) {
    const fileId = action.slice(PRESENTATION_RULE.length);
    return /^[A-Za-z0-9_-]{10,200}$/.test(fileId) ? { kind: "presentation", fileId } : null;
  }
  return null;
}

/** Activates the unified whole-file approval rule for a Google Doc or Presentation inside an open transaction. */
export async function enableGoogleFileEditRule(
  tx: Executor,
  orgId: string,
  actorId: string,
  channelId: string,
  kind: "document" | "presentation",
  fileId: string,
) {
  await tx
    .insert(googleRules)
    .values({ orgId, kind, fileId, createdByUserId: actorId })
    .onConflictDoUpdate({
      target: [googleRules.orgId, googleRules.kind, googleRules.fileId],
      set: { createdByUserId: actorId },
    });
  // Drop legacy per-agent rules for this file so the panel shows one clear whole-file toggle.
  const legacyActions =
    kind === "document"
      ? [`${DOCUMENT_RULE}${fileId}`]
      : [`${PRESENTATION_RULE}${fileId}`, `${PRESENTATION_IMAGE_RULE}${fileId}`];
  await tx
    .delete(approvalRules)
    .where(and(eq(approvalRules.orgId, orgId), inArray(approvalRules.action, legacyActions)));
  await recordAudit(tx, {
    orgId,
    ...actingFor(actorId),
    action: "google_file_rule.enabled",
    target: { type: "google_file", id: fileId },
    details: { kind, channelId },
  });
}

/** Whether a whole-file Docs/Slides rule exists for this card action (used only to skip `whyMissing` before preview). */
export async function hasGoogleFileEditRuleForAction(db: Database, orgId: string, action: string | undefined) {
  const parsed = googleFileRuleOfAction(action);
  if (!parsed) return false;
  const [rule] = await db
    .select({ createdByUserId: googleRules.createdByUserId })
    .from(googleRules)
    .where(fileRuleIdentity(orgId, parsed.kind, parsed.fileId));
  if (!rule) return false;
  return can(await getMembership(db, rule.createdByUserId, orgId), "administrator");
}

export async function googleFileEditRule(
  db: Database,
  orgId: string,
  actorId: string,
  channelId: string,
  kind: GoogleRuleKind,
  fileId: string,
  enabled?: boolean,
  connectionId?: string,
) {
  await requireChannelAccess(db, actorId, orgId, channelId);
  const member = await getMembership(db, actorId, orgId);
  const canChange = can(member, "administrator");
  if (kind === "spreadsheets") {
    const connections = await db
      .select()
      .from(connectorConnections)
      .where(
        and(
          eq(connectorConnections.orgId, orgId),
          isNull(connectorConnections.revokedAt),
          isNull(connectorConnections.ownerUserId),
          eq(connectorConnections.status, "active"),
        ),
      );
    const accounts = connections.flatMap((c) =>
      c.composioAccountId && composioToolkitOf(c.serverUrl) === "googlesheets"
        ? [{ id: c.id, label: c.accountLabel ?? c.label, key: sheetRuleKind(c.id, c.composioAccountId) }]
        : [],
    );
    const selected = connectionId
      ? accounts.find((account) => account.id === connectionId)
      : accounts.length === 1
        ? accounts[0]
        : undefined;
    const visibleAccounts = canChange ? accounts.map(({ id, label }) => ({ id, label })) : [];
    if (!selected) {
      if (enabled !== undefined) throw new ForbiddenError("Select a connected workspace Google Sheets account");
      return { enabled: false, canChange: false, accounts: visibleAccounts };
    }
    const key = fileRuleIdentity(orgId, selected.key, fileId);
    if (enabled !== undefined) {
      if (!canChange) throw new ForbiddenError("Only a workspace admin can change this rule");
      await db.transaction(async (tx) => {
        // Clear earlier authorizations of this connector as well, so a previous account cannot regain a revoked rule.
        await tx
          .delete(googleRules)
          .where(
            and(
              eq(googleRules.orgId, orgId),
              eq(googleRules.fileId, fileId),
              sql`${googleRules.kind} like ${`${SHEET_RULE_PREFIX}${selected.id}:%`}`,
            ),
          );
        if (enabled)
          await tx
            .insert(googleRules)
            .values({ orgId, kind: selected.key, fileId, createdByUserId: actorId })
            .onConflictDoNothing();
        await recordAudit(tx, {
          orgId,
          ...actingFor(actorId),
          action: enabled ? "google_file_rule.enabled" : "google_file_rule.disabled",
          target: { type: "google_file", id: fileId },
          details: { kind, channelId, connectionId: selected.id },
        });
      });
    }
    const [row] = await db.select({ id: googleRules.id }).from(googleRules).where(key);
    return { enabled: Boolean(row), canChange, accounts: visibleAccounts };
  }
  const key = fileRuleIdentity(orgId, kind, fileId);
  if (enabled !== undefined) {
    if (!canChange) throw new ForbiddenError("Only a workspace admin can change this rule");
    await db.transaction(async (tx) => {
      if (enabled) {
        await enableGoogleFileEditRule(tx, orgId, actorId, channelId, kind, fileId);
      } else {
        await tx.delete(googleRules).where(key);
        const actions =
          kind === "document"
            ? [`${DOCUMENT_RULE}${fileId}`]
            : [`${PRESENTATION_RULE}${fileId}`, `${PRESENTATION_IMAGE_RULE}${fileId}`];
        await tx
          .delete(approvalRules)
          .where(and(eq(approvalRules.orgId, orgId), inArray(approvalRules.action, actions)));
        await recordAudit(tx, {
          orgId,
          ...actingFor(actorId),
          action: "google_file_rule.disabled",
          target: { type: "google_file", id: fileId },
          details: { kind, channelId },
        });
      }
    });
  }
  const [rule] = await db.select({ id: googleRules.id }).from(googleRules).where(key);
  return { enabled: Boolean(rule), canChange };
}

/** The gateway supplies the exact account bound to the loaded Composio tool. */
export async function approvedGoogleSheetEdit(
  db: Database,
  orgId: string,
  connectionId: string,
  target: { fileId: string; accountId: string },
) {
  const [rule] = await db
    .select()
    .from(googleRules)
    .innerJoin(
      connectorConnections,
      and(
        eq(connectorConnections.id, connectionId),
        eq(connectorConnections.orgId, orgId),
        eq(connectorConnections.composioAccountId, target.accountId),
        eq(connectorConnections.status, "active"),
        isNull(connectorConnections.revokedAt),
        isNull(connectorConnections.ownerUserId),
      ),
    )
    .where(fileRuleIdentity(orgId, sheetRuleKind(connectionId, target.accountId), target.fileId));
  const saved = rule?.google_file_edit_rules;
  if (!saved) return null;
  return can(await getMembership(db, saved.createdByUserId, orgId), "administrator") ? saved : null;
}

/** Only the validated preview of the built-in Docs/Slides editor can resolve a file rule. */
export async function approvedGoogleFileEdit(
  db: Database,
  orgId: string,
  tool: string | undefined,
  target: { kind: string; url?: string | null } | undefined,
) {
  const kind =
    tool === "docs_edit" && target?.kind === "google_doc"
      ? "document"
      : tool === "slides_edit" && target?.kind === "google_slides"
        ? "presentation"
        : null;
  if (!kind || !target?.url || !URL.canParse(target.url)) return null;
  const url = new URL(target.url);
  const [type, marker, fileId] = url.pathname.split("/").slice(1);
  if (
    url.origin !== "https://docs.google.com" ||
    type !== kind ||
    marker !== "d" ||
    !fileId ||
    !/^[A-Za-z0-9_-]{10,200}$/.test(fileId)
  )
    return null;
  const [rule] = await db
    .select()
    .from(googleRules)
    .where(fileRuleIdentity(orgId, kind, fileId));
  if (!rule) return null;
  const member = await getMembership(db, rule.createdByUserId, orgId);
  return can(member, "administrator") ? rule : null;
}

/**
 * Drops every rule of these agents (their owner changed): the new owner decides afresh. Each removal is audited as
 * one removed by hand, so what the git proxy granted through a rule ends too (`pushGrants`).
 */
export async function dropAgentRules(
  tx: Executor,
  orgId: string,
  agentIds: string[],
  actor: { type: "person"; id: string },
) {
  if (agentIds.length === 0) return;
  const gone = await tx
    .delete(approvalRules)
    .where(and(eq(approvalRules.orgId, orgId), inArray(approvalRules.agentId, agentIds)))
    .returning();
  const owners = await personalOwners(tx, gone);
  for (const rule of gone) {
    await recordAudit(tx, {
      orgId,
      actor,
      action: RULE_REMOVED_AUDIT,
      target: { type: "agent", id: rule.agentId },
      details: {
        connectionId: rule.connectionId,
        tool: rule.tool,
        action: rule.action,
        reason: "owner_changed",
        ...personalOf(owners, rule),
      },
    });
  }
  // "Merge without asking" is the same kind of word, and goes with it.
  const cleared = await tx
    .update(agents)
    .set({ mergeRepos: [] })
    .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds), sql`${agents.mergeRepos} <> '[]'::jsonb`))
    .returning({ id: agents.id });
  for (const agent of cleared) {
    await recordAudit(tx, {
      orgId,
      actor,
      action: "agent.merge_repositories_changed",
      target: { type: "agent", id: agent.id },
      details: { repositories: [], reason: "owner_changed" },
    });
  }
}

export interface ApprovalRuleView {
  id: string;
  /** Null: a command on the agent's computer (`COMMAND_RULE_TOOL`). */
  connectionId: string | null;
  /** The connection's name ("Composio"); null for a command. */
  server: string | null;
  /** The server's own tool name. */
  tool: string;
  /** How the workspace labelled that tool (its review), else the tool's name. */
  toolLabel: string;
  /** The wrapped action; `''`: the tool itself. A document's rule names it only to who decides (`ruleDocuments`). */
  action: string;
  /** "Aprovar sempre neste documento" (or "nesta apresentação"): its title, to who decides the agent's approvals; else null. */
  document: string | null;
  createdByUserId: string | null;
  createdAt: string;
}

/**
 * The titles of the Google Docs and presentations these rules are about, as the last edit of each read them. A title may come from
 * someone's private conversation, and an id opens a document shared by link: only who decides the agent's approvals
 * reads either (`documentShown`).
 */
async function ruleDocuments(db: Database, orgId: string, actions: string[]): Promise<Map<string, string>> {
  const idsOf = (prefix: string) => actions.filter((a) => a.startsWith(prefix)).map((a) => a.slice(prefix.length));
  const [docs, decks] = [idsOf(DOCUMENT_RULE), [...idsOf(PRESENTATION_RULE), ...idsOf(PRESENTATION_IMAGE_RULE)]];
  const titles = new Map<string, string>();
  if (docs.length > 0) {
    const rows = await db
      .selectDistinctOn([googleDocEdits.documentId], { id: googleDocEdits.documentId, title: googleDocEdits.title })
      .from(googleDocEdits)
      .where(and(eq(googleDocEdits.orgId, orgId), inArray(googleDocEdits.documentId, docs)))
      .orderBy(googleDocEdits.documentId, desc(googleDocEdits.createdAt));
    for (const r of rows) titles.set(`${DOCUMENT_RULE}${r.id}`, r.title);
  }
  if (decks.length > 0) {
    const { presentationId, title, createdAt } = googleSlideEdits;
    const rows = await db
      .selectDistinctOn([presentationId], { id: presentationId, title })
      .from(googleSlideEdits)
      .where(and(eq(googleSlideEdits.orgId, orgId), inArray(presentationId, decks)))
      .orderBy(presentationId, desc(createdAt));
    for (const r of rows) {
      titles.set(`${PRESENTATION_RULE}${r.id}`, r.title);
      titles.set(`${PRESENTATION_IMAGE_RULE}${r.id}`, r.title);
    }
  }
  return titles;
}

function documentShown(titles: Map<string, string>, action: string, decides: boolean) {
  const file = FILE_RULES.find((prefix) => action.startsWith(prefix));
  return decides || !file ? { action, document: titles.get(action) ?? null } : { action: file, document: null };
}

/** An agent's rules, oldest first, for anyone in the workspace (its page lists them). */
export async function listApprovalRules(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
): Promise<ApprovalRuleView[]> {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const agent = await getAgent(db, orgId, agentId);
  if (!agent) throw new NotFoundError("Agent not found");
  const decides = removesRulesOf(membership, actorId, agent.ownerUserId);
  const rows = await db
    .select({
      id: approvalRules.id,
      connectionId: approvalRules.connectionId,
      server: connectorConnections.label,
      tool: approvalRules.tool,
      toolLabel: customTools.label,
      action: approvalRules.action,
      createdByUserId: approvalRules.createdByUserId,
      createdAt: approvalRules.createdAt,
      ownerUserId: connectorConnections.ownerUserId,
    })
    .from(approvalRules)
    .leftJoin(connectorConnections, eq(connectorConnections.id, approvalRules.connectionId))
    .leftJoin(
      customTools,
      and(eq(customTools.connectionId, approvalRules.connectionId), eq(customTools.name, approvalRules.tool)),
    )
    .where(and(eq(approvalRules.orgId, orgId), eq(approvalRules.agentId, agentId)))
    .orderBy(asc(approvalRules.createdAt), asc(approvalRules.id));
  const titles = decides
    ? await ruleDocuments(
        db,
        orgId,
        rows.map((r) => r.action),
      )
    : new Map<string, string>();
  // Someone else's personal connection: its tools are theirs to know of (ADR 0099 addendum).
  return rows
    .filter((r) => !r.ownerUserId || r.ownerUserId === actorId)
    .map(({ ownerUserId: _, ...r }) => ({
      ...r,
      ...documentShown(titles, r.action, decides),
      toolLabel: r.toolLabel || r.tool,
      createdAt: r.createdAt.toISOString(),
    }));
}

/** The audit row of a removed rule, `details` `{ connectionId, tool, action }`: the git proxy reads it too (`pushGrants`). */
export const RULE_REMOVED_AUDIT = "agent.approval_rule_removed";

/** Who removes an agent's rules: whoever decides its approvals (`decidesAgentApprovals`, with the membership in hand). */
const removesRulesOf = (membership: Membership, actorId: string, agentOwnerUserId: string | null) =>
  can(membership, "approve_actions") || agentOwnerUserId === actorId;

/** Removes one rule: the next call of that kind asks again. Whoever decides its approvals (`approve_actions`, the agent's owner). */
export async function removeApprovalRule(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  ruleId: string,
) {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const agent = await getAgent(db, orgId, agentId);
  if (!agent) throw new NotFoundError("Agent not found");
  if (!removesRulesOf(membership, actorId, agent.ownerUserId)) {
    throw new ForbiddenError("Only the agent's owner or an admin can change this");
  }
  await db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(approvalRules)
      .where(and(eq(approvalRules.id, ruleId), eq(approvalRules.orgId, orgId), eq(approvalRules.agentId, agentId)))
      .returning();
    if (!gone) throw new NotFoundError("Rule not found");
    await recordAudit(tx, {
      orgId,
      ...actingFor(actorId),
      action: RULE_REMOVED_AUDIT,
      target: { type: "agent", id: agentId },
      details: {
        connectionId: gone.connectionId,
        tool: gone.tool,
        action: gone.action,
        ...personalOf(await personalOwners(tx, [gone]), gone),
      },
    });
  });
}

export interface OrgApprovalRuleView extends ApprovalRuleView {
  agentId: string;
  agentName: string;
  agentHandle: string;
  /** Who made the rule, by name; null when unknown or since removed. */
  createdByName: string | null;
}

/**
 * Every "Aprovar sempre" rule of the workspace's agents, for the workspace's governance screen, by agent name and
 * oldest first. A reader sees the rules of the agents whose approvals they decide (`approve_actions`, or the agent is
 * theirs) or that they manage (`managesAgent`); a member with neither sees none. Rules on someone else's own connection
 * stay out, as on the agent's page (ADR 0099 addendum).
 */
export async function listOrgApprovalRules(
  db: Database,
  actorId: string,
  orgId: string,
): Promise<OrgApprovalRuleView[]> {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const rows = await db
    .select({
      id: approvalRules.id,
      agentId: approvalRules.agentId,
      agentName: agents.name,
      agentHandle: agents.handle,
      connectionId: approvalRules.connectionId,
      server: connectorConnections.label,
      tool: approvalRules.tool,
      toolLabel: customTools.label,
      action: approvalRules.action,
      createdByUserId: approvalRules.createdByUserId,
      createdByName: users.name,
      createdAt: approvalRules.createdAt,
      connectionOwnerUserId: connectorConnections.ownerUserId,
      ...REACH_COLUMNS,
    })
    .from(approvalRules)
    .innerJoin(agents, and(eq(agents.id, approvalRules.agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)))
    .leftJoin(connectorConnections, eq(connectorConnections.id, approvalRules.connectionId))
    .leftJoin(
      customTools,
      and(eq(customTools.connectionId, approvalRules.connectionId), eq(customTools.name, approvalRules.tool)),
    )
    .leftJoin(users, eq(users.id, approvalRules.createdByUserId))
    .where(eq(approvalRules.orgId, orgId))
    .orderBy(asc(agents.name), asc(approvalRules.createdAt), asc(approvalRules.id));
  const titles = await ruleDocuments(
    db,
    orgId,
    rows.map((r) => r.action),
  );
  return rows
    .filter(
      (r) =>
        (!r.connectionOwnerUserId || r.connectionOwnerUserId === actorId) &&
        (removesRulesOf(membership, actorId, r.ownerUserId) || managesAgent(r, actorId, membership)),
    )
    .map((r) => ({
      id: r.id,
      agentId: r.agentId,
      agentName: r.agentName,
      agentHandle: r.agentHandle,
      connectionId: r.connectionId,
      server: r.server,
      tool: r.tool,
      toolLabel: r.toolLabel || r.tool,
      ...documentShown(titles, r.action, removesRulesOf(membership, actorId, r.ownerUserId)),
      createdByUserId: r.createdByUserId,
      createdByName: r.createdByName ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
}

/**
 * Removes one rule from the governance screen, by its id alone: its agent is looked up, then `removeApprovalRule`
 * decides and audits as it does from the agent's page.
 */
export async function removeOrgApprovalRule(
  db: Database,
  actorId: string,
  orgId: string,
  ruleId: string,
): Promise<{ agentId: string; ruleId: string }> {
  await requirePermission(db, actorId, orgId, "read");
  const [rule] = await db
    .select({ agentId: approvalRules.agentId })
    .from(approvalRules)
    .innerJoin(agents, and(eq(agents.id, approvalRules.agentId), isNull(agents.deletedAt)))
    .where(and(eq(approvalRules.id, ruleId), eq(approvalRules.orgId, orgId)));
  if (!rule) throw new NotFoundError("Rule not found");
  await removeApprovalRule(db, actorId, orgId, rule.agentId, ruleId);
  return { agentId: rule.agentId, ruleId };
}

/** The person each rule's own connection is of, for its audit line's `personalOf` (`listAudit`). */
async function personalOwners(tx: Executor, rules: { connectionId: string | null }[]) {
  const ids = [...new Set(rules.flatMap((r) => (r.connectionId ? [r.connectionId] : [])))];
  if (ids.length === 0) return new Map<string, string>();
  const rows = await tx
    .select({ id: connectorConnections.id, owner: connectorConnections.ownerUserId })
    .from(connectorConnections)
    .where(inArray(connectorConnections.id, ids));
  return new Map(rows.flatMap((r) => (r.owner ? [[r.id, r.owner] as const] : [])));
}

const personalOf = (owners: Map<string, string>, rule: { connectionId: string | null }) => {
  const owner = rule.connectionId ? owners.get(rule.connectionId) : undefined;
  return owner ? { personalOf: owner } : {};
};
