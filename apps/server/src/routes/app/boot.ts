import { AsyncLocalStorage } from "node:async_hooks";
import { and, asc, type Database, eq, inArray, schema } from "@dougbot/db";
import { getMembership } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { shareRequestSession } from "../../auth";
import { apiError } from "../../http/errors";
import { type AppDeps, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";
import { DmSurfaceParam } from "./dms";

const tags = ["Organizations"];

/**
 * What a workspace's first screen reads, each by the route that answers it alone (ADR 0268): the name an app asks
 * for, and the path under `/organizations/{orgId}`. The same answer, byte for byte, as asking that route.
 */
export const BOOT_PARTS = {
  channels: "/channels",
  dms: "/dms",
  agents: "/agents",
  formerAgents: "/former-agents",
  members: "/members",
  roles: "/roles",
  agentStatus: "/agent-status",
  working: "/active-runs",
  approvals: "/approvals",
  notificationCount: "/notifications/count",
  unreadThreads: "/unread-threads",
  machineOutages: "/machines/outages",
  sidebarView: "/me/sidebar/view",
} as const;

export type BootPart = keyof typeof BOOT_PARTS;
const PART_NAMES = Object.keys(BOOT_PARTS) as BootPart[];

/** The request's headers a part's request carries: the session and the app's own, never a body's or an encoding. */
const DROPPED_HEADERS = ["accept-encoding", "content-length", "content-type", "transfer-encoding", "connection"];

// ── Per-request shared DB snapshot for `GET /boot` ────────────────────────────────────────────────────────────

type AgentRow = typeof schema.agents.$inferSelect;
type OrgSettingsRow = typeof schema.organizationSettings.$inferSelect;
type ProviderCredentialRow = typeof schema.providerCredentials.$inferSelect;

const OPEN_RUN_STATUSES = ["queued", "running", "waiting_approval", "waiting_input"] as const;
const OPEN_RUN_STATUS_SET = new Set<string>(OPEN_RUN_STATUSES);

function buildColumnMap(table: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [prop, col] of Object.entries(table)) {
    const name = (col as { name?: unknown; table?: unknown } | null)?.name;
    const owner = (col as { table?: unknown } | null)?.table;
    if (typeof name === "string" && owner === table) map.set(name, prop);
  }
  return map;
}

const AGENT_COLS = buildColumnMap(schema.agents as unknown as Record<string, unknown>);
const ORG_SETTINGS_COLS = buildColumnMap(schema.organizationSettings as unknown as Record<string, unknown>);
const CREDENTIAL_COLS = buildColumnMap(schema.providerCredentials as unknown as Record<string, unknown>);

interface SelectedFieldEntry {
  path: string[];
  field: unknown;
}

function isSelectedFieldsArray(fields: unknown): fields is SelectedFieldEntry[] {
  return (
    Array.isArray(fields) &&
    fields.every((item) => item && typeof item === "object" && Array.isArray((item as SelectedFieldEntry).path))
  );
}

function setNestedPath(target: Record<string, unknown>, path: string[], value: unknown) {
  let cursor = target;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i] as string;
    let next = cursor[key];
    if (!next || typeof next !== "object") {
      next = {};
      cursor[key] = next;
    }
    cursor = next as Record<string, unknown>;
  }
  const leaf = path[path.length - 1];
  if (leaf !== undefined) cursor[leaf] = value;
}

function projectRow(
  row: Record<string, unknown>,
  fields: Record<string, unknown>,
  colToProp: Map<string, string>,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    const colName = (field as { name?: unknown; table?: unknown } | null)?.name;
    if (typeof colName === "string") {
      const prop = colToProp.get(colName);
      if (!prop) return null;
      out[key] = row[prop];
    } else if (field && typeof field === "object" && !Array.isArray(field)) {
      const nested = projectRow(row, field as Record<string, unknown>, colToProp);
      if (!nested) return null;
      out[key] = nested;
    } else {
      return null;
    }
  }
  return out;
}

function projectRows(
  rows: Record<string, unknown>[],
  fields: unknown,
  colToProp: Map<string, string>,
): Record<string, unknown>[] | null {
  if (!fields) return null;
  if (isSelectedFieldsArray(fields)) {
    const mappings: Array<{ path: string[]; prop: string }> = [];
    for (const entry of fields) {
      const colName = (entry.field as { name?: unknown } | null)?.name;
      if (typeof colName !== "string") return null;
      const prop = colToProp.get(colName);
      if (!prop) return null;
      mappings.push({ path: entry.path, prop });
    }
    if (rows.length === 0) return [];
    const out: Record<string, unknown>[] = [];
    for (const row of rows) {
      const obj: Record<string, unknown> = {};
      for (const { path, prop } of mappings) setNestedPath(obj, path, row[prop]);
      out.push(obj);
    }
    return out;
  }
  if (typeof fields !== "object") return null;
  const fieldObj = fields as Record<string, unknown>;
  if (rows.length === 0) {
    // Verify fields are plain columns of this table even when empty so expression queries still run normally.
    for (const field of Object.values(fieldObj)) {
      const colName = (field as { name?: unknown } | null)?.name;
      if (typeof colName === "string") {
        if (!colToProp.has(colName)) return null;
      } else if (!field || typeof field !== "object" || Array.isArray(field)) {
        return null;
      }
    }
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const row of rows) {
    const mapped = projectRow(row, fieldObj, colToProp);
    if (!mapped) return null;
    out.push(mapped);
  }
  return out;
}

function unwrapParens(s: string): string {
  let text = s.trim();
  while (text.startsWith("(") && text.endsWith(")")) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < text.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (!wrapsWhole) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

function splitTopLevelAnd(expr: string): string[] {
  const inner = unwrapParens(expr);
  const rawParts: string[] = [];
  let depth = 0;
  let start = 0;
  let inSingle = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && inner.startsWith(" and ", i)) {
      rawParts.push(unwrapParens(inner.slice(start, i)));
      i += 4;
      start = i + 1;
    }
  }
  rawParts.push(unwrapParens(inner.slice(start)));
  if (rawParts.length === 1) return rawParts;
  return rawParts.flatMap((part) => splitTopLevelAnd(part));
}

function parseSimpleSelect(
  norm: string,
  tableName: string,
): { whereClauses: string[]; orderBy: string | null; limitExpr: string | null } | null {
  if (!norm.startsWith("select ")) return null;
  if (
    norm.includes(" join ") ||
    norm.includes(" group by ") ||
    norm.includes(" having ") ||
    norm.includes(" distinct ") ||
    norm.includes(" union ")
  ) {
    return null;
  }
  const marker = ` from "${tableName}" where `;
  const fromIdx = norm.indexOf(marker);
  if (fromIdx === -1) return null;
  // Ensure no subqueries in select list or predicates.
  if (norm.indexOf("(select ") !== -1 || norm.indexOf("exists (") !== -1 || norm.indexOf("exists(") !== -1) {
    return null;
  }
  let rest = norm.slice(fromIdx + marker.length).trim();
  let limitExpr: string | null = null;
  const limitMatch = /\s+limit\s+(\$\d+|\d+)$/.exec(rest);
  if (limitMatch) {
    limitExpr = limitMatch[1] ?? null;
    rest = rest.slice(0, limitMatch.index).trim();
  }
  if (rest.includes(" offset ")) return null;
  let orderBy: string | null = null;
  const orderIdx = rest.indexOf(" order by ");
  if (orderIdx !== -1) {
    orderBy = rest.slice(orderIdx + " order by ".length).trim();
    rest = rest.slice(0, orderIdx).trim();
  }
  return { whereClauses: splitTopLevelAnd(rest), orderBy, limitExpr };
}

function resolveLimit(limitExpr: string | null, params: unknown[]): number | null {
  if (!limitExpr) return null;
  if (limitExpr.startsWith("$")) {
    const idx = Number(limitExpr.slice(1)) - 1;
    const val = Number(params[idx]);
    return Number.isInteger(val) && val >= 0 ? val : -1;
  }
  const val = Number(limitExpr);
  return Number.isInteger(val) && val >= 0 ? val : -1;
}

function paramValue(token: string, params: unknown[]): unknown {
  if (!token.startsWith("$")) return undefined;
  const idx = Number(token.slice(1)) - 1;
  return idx >= 0 && idx < params.length ? params[idx] : undefined;
}

const MUTATION_SQL_RE = /\b(?:insert|update|delete|for\s+update|for\s+share|nextval)\b/i;

interface BootSnapshot {
  orgId: string;
  rawDb: Database;
  agentsPromise?: Promise<AgentRow[]>;
  orgSettingsPromise?: Promise<OrgSettingsRow[]>;
  credentialsPromise?: Promise<ProviderCredentialRow[]>;
  hasActiveRunsPromise?: Promise<boolean>;
  queryCache: Map<string, Promise<unknown>>;
}

const bootSnapshotStorage = new AsyncLocalStorage<BootSnapshot>();
const patchedSessions = new WeakSet<object>();

interface DrizzlePreparedLike {
  execute(placeholderValues?: Record<string, unknown>): Promise<unknown>;
}

interface DrizzleSessionLike {
  prepareQuery(
    query: { sql: string; params: unknown[] },
    fields: Record<string, unknown> | undefined,
    name: string | undefined,
    isResponseInArrayMode: boolean,
    customResultMapper?: (rows: unknown[][]) => unknown,
    queryMetadata?: unknown,
    cacheConfig?: unknown,
  ): DrizzlePreparedLike;
}

function getAllAgents(s: BootSnapshot): Promise<AgentRow[]> {
  if (!s.agentsPromise) {
    s.agentsPromise = bootSnapshotStorage.run(
      undefined as unknown as BootSnapshot,
      async () =>
        await s.rawDb
          .select()
          .from(schema.agents)
          .where(eq(schema.agents.orgId, s.orgId))
          .orderBy(asc(schema.agents.createdAt), asc(schema.agents.name)),
    );
  }
  return s.agentsPromise;
}

function getOrgSettingsRows(s: BootSnapshot): Promise<OrgSettingsRow[]> {
  if (!s.orgSettingsPromise) {
    s.orgSettingsPromise = bootSnapshotStorage.run(
      undefined as unknown as BootSnapshot,
      async () =>
        await s.rawDb.select().from(schema.organizationSettings).where(eq(schema.organizationSettings.orgId, s.orgId)),
    );
  }
  return s.orgSettingsPromise;
}

function getCredentialsRows(s: BootSnapshot): Promise<ProviderCredentialRow[]> {
  if (!s.credentialsPromise) {
    s.credentialsPromise = bootSnapshotStorage.run(
      undefined as unknown as BootSnapshot,
      async () =>
        await s.rawDb.select().from(schema.providerCredentials).where(eq(schema.providerCredentials.orgId, s.orgId)),
    );
  }
  return s.credentialsPromise;
}

function hasActiveRuns(s: BootSnapshot): Promise<boolean> {
  if (!s.hasActiveRunsPromise) {
    s.hasActiveRunsPromise = bootSnapshotStorage.run(undefined as unknown as BootSnapshot, async () => {
      const rows = await s.rawDb
        .select({ id: schema.agentRuns.id })
        .from(schema.agentRuns)
        .where(and(eq(schema.agentRuns.orgId, s.orgId), inArray(schema.agentRuns.status, [...OPEN_RUN_STATUSES])))
        .limit(1);
      return rows.length > 0;
    });
  }
  return s.hasActiveRunsPromise;
}

function tryAgentsQuery(
  s: BootSnapshot,
  norm: string,
  params: unknown[],
  fields: Record<string, unknown> | undefined,
): (() => Promise<unknown>) | null {
  if (!fields) return null;
  const parsed = parseSimpleSelect(norm, "agents");
  if (!parsed) return null;
  const limit = resolveLimit(parsed.limitExpr, params);
  if (limit === -1) return null;
  let hasOrg = false;
  let archived: "any" | "null" | "not_null" = "any";
  let requireNotDeleted = false;
  let builtin: string | null | undefined;
  let requirePrevHandles = false;
  for (const clause of parsed.whereClauses) {
    const eqOrg = /^"agents"\."org_id" = (\$\d+)$/.exec(clause);
    if (eqOrg) {
      if (paramValue(eqOrg[1] as string, params) !== s.orgId) return null;
      hasOrg = true;
      continue;
    }
    if (clause === '"agents"."archived_at" is null') {
      archived = "null";
      continue;
    }
    if (clause === '"agents"."archived_at" is not null') {
      archived = "not_null";
      continue;
    }
    if (clause === '"agents"."deleted_at" is null') {
      requireNotDeleted = true;
      continue;
    }
    if (clause === '"agents"."builtin" is null') {
      builtin = null;
      continue;
    }
    const eqBuiltin = /^"agents"\."builtin" = (\$\d+|'[^']*')$/.exec(clause);
    if (eqBuiltin) {
      const tok = eqBuiltin[1] as string;
      const val = tok.startsWith("'") ? tok.slice(1, -1) : paramValue(tok, params);
      if (typeof val !== "string") return null;
      builtin = val;
      continue;
    }
    if (clause === 'cardinality("agents"."previous_handles") > 0') {
      requirePrevHandles = true;
      continue;
    }
    return null;
  }
  if (!hasOrg) return null;
  let sortMode: "created" | "archived_desc" | "none" = "none";
  if (parsed.orderBy === null) {
    sortMode = "none";
  } else if (
    parsed.orderBy === '"agents"."created_at" asc, "agents"."name" asc' ||
    parsed.orderBy === '"agents"."created_at", "agents"."name"' ||
    parsed.orderBy === '"agents"."created_at" asc' ||
    parsed.orderBy === '"agents"."created_at"'
  ) {
    sortMode = "created";
  } else if (
    parsed.orderBy === '"agents"."archived_at" desc' ||
    parsed.orderBy === '"agents"."archived_at" desc, "agents"."name" asc'
  ) {
    sortMode = "archived_desc";
  } else {
    return null;
  }
  // Verify fields are plain columns of `agents` before taking ownership of the query.
  if (projectRows([], fields, AGENT_COLS) === null) return null;
  return async () => {
    let rows = (await getAllAgents(s)).filter((a) => {
      if (archived === "null" && a.archivedAt !== null) return false;
      if (archived === "not_null" && a.archivedAt === null) return false;
      if (requireNotDeleted && a.deletedAt !== null) return false;
      if (builtin === null && a.builtin !== null) return false;
      if (typeof builtin === "string" && a.builtin !== builtin) return false;
      if (requirePrevHandles && (!Array.isArray(a.previousHandles) || a.previousHandles.length === 0)) return false;
      return true;
    });
    if (sortMode === "archived_desc") {
      rows = [...rows].sort(
        (a, b) => (b.archivedAt?.getTime() ?? 0) - (a.archivedAt?.getTime() ?? 0) || a.name.localeCompare(b.name),
      );
    }
    if (limit !== null) rows = rows.slice(0, limit);
    return projectRows(rows as unknown as Record<string, unknown>[], fields, AGENT_COLS);
  };
}

function tryOrgSettingsQuery(
  s: BootSnapshot,
  norm: string,
  params: unknown[],
  fields: Record<string, unknown> | undefined,
): (() => Promise<unknown>) | null {
  if (!fields) return null;
  const parsed = parseSimpleSelect(norm, "organization_settings");
  if (!parsed || parsed.orderBy !== null || parsed.whereClauses.length !== 1) return null;
  const limit = resolveLimit(parsed.limitExpr, params);
  if (limit === -1) return null;
  const eqOrg = /^"organization_settings"\."org_id" = (\$\d+)$/.exec(parsed.whereClauses[0] ?? "");
  if (!eqOrg || paramValue(eqOrg[1] as string, params) !== s.orgId) return null;
  if (projectRows([], fields, ORG_SETTINGS_COLS) === null) return null;
  return async () => {
    const all = await getOrgSettingsRows(s);
    const sliced = limit !== null ? all.slice(0, limit) : all;
    return projectRows(sliced as unknown as Record<string, unknown>[], fields, ORG_SETTINGS_COLS);
  };
}

function tryCredentialsQuery(
  s: BootSnapshot,
  norm: string,
  params: unknown[],
  fields: Record<string, unknown> | undefined,
): (() => Promise<unknown>) | null {
  if (!fields) return null;
  const parsed = parseSimpleSelect(norm, "provider_credentials");
  if (!parsed) return null;
  const limit = resolveLimit(parsed.limitExpr, params);
  if (limit === -1) return null;
  let hasOrg = false;
  let requireActive = false;
  let requireUnrefused = false;
  let provider: string | undefined;
  for (const clause of parsed.whereClauses) {
    const eqOrg = /^"provider_credentials"\."org_id" = (\$\d+)$/.exec(clause);
    if (eqOrg) {
      if (paramValue(eqOrg[1] as string, params) !== s.orgId) return null;
      hasOrg = true;
      continue;
    }
    if (clause === '"provider_credentials"."revoked_at" is null') {
      requireActive = true;
      continue;
    }
    if (clause === '"provider_credentials"."refused_at" is null') {
      requireUnrefused = true;
      continue;
    }
    const eqProvider = /^"provider_credentials"\."provider" = (\$\d+)$/.exec(clause);
    if (eqProvider) {
      const val = paramValue(eqProvider[1] as string, params);
      if (typeof val !== "string") return null;
      provider = val;
      continue;
    }
    return null;
  }
  if (!hasOrg) return null;
  let sortDir: "none" | "asc" | "desc" = "none";
  if (parsed.orderBy === null) sortDir = "none";
  else if (
    parsed.orderBy === '"provider_credentials"."created_at" asc' ||
    parsed.orderBy === '"provider_credentials"."created_at"'
  ) {
    sortDir = "asc";
  } else if (parsed.orderBy === '"provider_credentials"."created_at" desc') {
    sortDir = "desc";
  } else {
    return null;
  }
  if (projectRows([], fields, CREDENTIAL_COLS) === null) return null;
  return async () => {
    let rows = (await getCredentialsRows(s)).filter((c) => {
      if (requireActive && c.revokedAt !== null) return false;
      if (requireUnrefused && c.refusedAt !== null) return false;
      if (provider !== undefined && c.provider !== provider) return false;
      return true;
    });
    if (sortDir !== "none") {
      const mul = sortDir === "asc" ? 1 : -1;
      rows = [...rows].sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) * mul);
    }
    if (limit !== null) rows = rows.slice(0, limit);
    return projectRows(rows as unknown as Record<string, unknown>[], fields, CREDENTIAL_COLS);
  };
}

function isOpenAgentRunsSelect(s: BootSnapshot, norm: string, params: unknown[]): boolean {
  const parsed = parseSimpleSelect(norm, "agent_runs");
  if (!parsed || parsed.orderBy !== null || parsed.limitExpr !== null || parsed.whereClauses.length !== 2) return false;
  let hasOrg = false;
  let hasStatuses = false;
  for (const clause of parsed.whereClauses) {
    const eqOrg = /^"agent_runs"\."org_id" = (\$\d+)$/.exec(clause);
    if (eqOrg) {
      if (paramValue(eqOrg[1] as string, params) !== s.orgId) return false;
      hasOrg = true;
      continue;
    }
    const inStatus = /^"agent_runs"\."status" in \(([^)]+)\)$/.exec(clause);
    if (inStatus) {
      const tokens = (inStatus[1] ?? "").split(",").map((t) => t.trim());
      if (tokens.length !== OPEN_RUN_STATUSES.length) return false;
      const values = tokens.map((tok) =>
        tok.startsWith("'") && tok.endsWith("'") ? tok.slice(1, -1) : paramValue(tok, params),
      );
      if (values.every((v) => typeof v === "string" && OPEN_RUN_STATUS_SET.has(v)) && new Set(values).size === 4) {
        hasStatuses = true;
        continue;
      }
    }
    return false;
  }
  return hasOrg && hasStatuses;
}

function wrapPreparedForBoot(
  snapshot: BootSnapshot,
  prepared: DrizzlePreparedLike,
  query: { sql: string; params: unknown[] },
  fields: Record<string, unknown> | undefined,
  customResultMapper: ((rows: unknown[][]) => unknown) | undefined,
): DrizzlePreparedLike {
  const norm = query.sql.replace(/\s+/g, " ").trim().toLowerCase();
  if (!(norm.startsWith("select ") || norm.startsWith("with ")) || MUTATION_SQL_RE.test(norm)) {
    return prepared;
  }
  const wrapped = Object.create(prepared) as DrizzlePreparedLike;
  wrapped.execute = async (placeholderValues?: Record<string, unknown>) => {
    const hasPlaceholders = placeholderValues && Object.keys(placeholderValues).length > 0;
    if (hasPlaceholders || customResultMapper) return prepared.execute(placeholderValues);
    const params = query.params;

    // 1. Short-circuit both duplicate `anchorsSql` recursive CTEs (`agentWorkFor` & `listWorkingRuns`) and the
    // `agent_runs` open-status scan (`loadAgentStatuses`) when a lightweight index probe confirms 0 active runs.
    if (
      !fields &&
      norm.startsWith("with recursive up(run_id, cur, depth, for_agent, handed_at) as (") &&
      params[0] === snapshot.orgId
    ) {
      if (!(await hasActiveRuns(snapshot))) return Object.assign([], { rows: [] });
    }
    if (fields && isOpenAgentRunsSelect(snapshot, norm, params)) {
      if (!(await hasActiveRuns(snapshot))) return [];
    }

    // 2. Serve repeated `agents`, `organization_settings`, and `provider_credentials` scans from shared per-request
    // table snapshots.
    const tableLoader =
      tryAgentsQuery(snapshot, norm, params, fields) ??
      tryOrgSettingsQuery(snapshot, norm, params, fields) ??
      tryCredentialsQuery(snapshot, norm, params, fields);
    if (tableLoader) {
      const projected = await tableLoader();
      if (projected !== null) return projected;
    }

    // 3. Deduplicate identical read-only `(sql, params)` queries across parallel `/boot` parts (e.g. membership checks).
    let cacheKey: string | null = null;
    try {
      cacheKey = `${query.sql}\0${JSON.stringify(params)}`;
    } catch {
      cacheKey = null;
    }
    if (!cacheKey) return prepared.execute(placeholderValues);
    let inflight = snapshot.queryCache.get(cacheKey);
    if (!inflight) {
      inflight = prepared.execute(placeholderValues).catch((err) => {
        snapshot.queryCache.delete(cacheKey as string);
        throw err;
      });
      snapshot.queryCache.set(cacheKey, inflight);
    }
    const result = await inflight;
    return Array.isArray(result) ? [...result] : result;
  };
  return wrapped;
}

/**
 * Wraps `db` with a zero-overhead `AsyncLocalStorage` hook so that only inside `GET …/boot` requests, all 13 parallel
 * sub-loaders transparently share per-request `agents`, `organization_settings`, `provider_credentials`, active-runs
 * and exact-SQL snapshots without altering any route's logic or response shape.
 */
export function withBootSnapshotDb(db: Database): Database {
  const rawSession = (db as unknown as { session?: DrizzleSessionLike }).session;
  if (!rawSession || typeof rawSession.prepareQuery !== "function") return db;
  if (patchedSessions.has(rawSession)) return db;
  patchedSessions.add(rawSession);
  const origPrepareQuery = rawSession.prepareQuery.bind(rawSession);
  rawSession.prepareQuery = (
    query,
    fields,
    name,
    isResponseInArrayMode,
    customResultMapper,
    queryMetadata,
    cacheConfig,
  ) => {
    const prepared = origPrepareQuery(
      query,
      fields,
      name,
      isResponseInArrayMode,
      customResultMapper,
      queryMetadata,
      cacheConfig,
    );
    const snapshot = bootSnapshotStorage.getStore();
    return snapshot ? wrapPreparedForBoot(snapshot, prepared, query, fields, customResultMapper) : prepared;
  };
  return db;
}

/**
 * `GET …/boot` (ADR 0268): a workspace's first screen in one round trip. Each part is read in-process through the
 * route that answers it alone (`ask`), sharing a single per-request session and DB snapshot (`withBootSnapshotDb`)
 * so its answer, its checks and its errors match that route byte for byte without repeating `agents`, settings,
 * credentials or active-runs CTE scans across parts. A part that fails says its status and the app reads it on its own.
 */
export function bootRoutes(deps: AppDeps, ask: (request: Request) => Promise<Response>) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/:orgId/boot", requireSession(deps.auth));
  const rawDb = withBootSnapshotDb(deps.db);
  endpoints.get(
    "/organizations/{orgId}/boot",
    {
      summary: "A workspace's first screen in one read",
      description: `Each part is exactly what its own route answers (status and body), read in one request (ADR 0268): ${PART_NAMES.map(
        (p) => `\`${p}\` (\`GET …${BOOT_PARTS[p]}\`)`,
      ).join(
        ", ",
      )}. \`parts\` names the ones wanted (default: all; unknown names are left out). A part that failed has its status and its error; read it from its route.`,
      request: {
        params: OrgParams,
        query: z.object({
          surface: DmSurfaceParam,
          parts: z
            .string()
            .max(400)
            .optional()
            .openapi({ description: "Comma-separated part names; all when absent.", example: "channels,dms,agents" }),
        }),
      },
      responses: {
        200: json(
          z
            .object({
              parts: z.record(
                z.string(),
                z.object({
                  status: z.number().int().openapi({ description: "What its own route answered." }),
                  body: z.unknown().openapi({ description: "Its own route's JSON body; null when it had none." }),
                }),
              ),
            })
            .openapi("WorkspaceBoot"),
        ),
        ...errors,
      },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const query = c.req.valid("query");
      const asked = query.parts?.split(",").map((p) => p.trim());
      const wanted = asked ? PART_NAMES.filter((p) => asked.includes(p)) : PART_NAMES;
      const headers = new Headers(c.req.raw.headers);
      for (const name of DROPPED_HEADERS) headers.delete(name);
      const base = new URL(c.req.url);
      const snapshot: BootSnapshot = { orgId, rawDb, queryCache: new Map() };
      const read = async (part: BootPart) => {
        const url = new URL(`/api/app/organizations/${encodeURIComponent(orgId)}${BOOT_PARTS[part]}`, base);
        if (part === "dms" && query.surface) url.searchParams.set("surface", query.surface);
        try {
          const sub = new Request(url.href, { method: "GET", headers });
          shareRequestSession(c.req.raw.headers, sub.headers);
          const res = await ask(sub);
          const type = res.headers.get("content-type") ?? "";
          if (!type.includes("json")) {
            await res.body?.cancel();
            return [part, res.status, "null"] as const;
          }
          // Stitch the raw JSON text each sub-route already serialized instead of parsing 13 JSON payloads only to
          // re-serialize them back into one response.
          const raw = await res.text();
          return [part, res.status, raw.length > 0 ? raw : "null"] as const;
        } catch (error) {
          deps.log?.warn("boot part failed", { part, error });
          return [part, 500, "null"] as const;
        }
      };
      // The membership and the parts side by side inside the shared per-request DB snapshot: each part checks the
      // membership itself, so nothing it says reaches who isn't in the workspace, and the one refusal below replaces
      // their answers.
      const [member, answers] = await bootSnapshotStorage.run(snapshot, () =>
        Promise.all([getMembership(deps.db, c.get("user").id, orgId), Promise.all(wanted.map(read))]),
      );
      // One refusal for who isn't in the workspace, rather than one per part.
      if (!member) return apiError(c, 404, "not_found", "Organization not found");
      const stitched = `{"parts":{${answers.map(([part, status, raw]) => `${JSON.stringify(part)}:{"status":${status},"body":${raw}}`).join(",")}}}`;
      return c.body(stitched, 200, { "content-type": "application/json; charset=UTF-8" }) as never;
    },
  );
  return app;
}
