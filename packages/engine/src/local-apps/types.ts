/**
 * Installable Mini-Apps (docs/adr/doug-0133-mini-apps.md).
 * Adapted from OpenMausBot (`shared/local-apps.ts`, Copyright 2026 Milind Soni and OpenMausBot contributors,
 * Apache-2.0).
 */

export const LOCAL_APP_ID = /^la_[A-Za-z0-9_-]{16}$/;
export const LOCAL_APP_NAME_MAX = 80;
export const LOCAL_APP_VERSIONS = 20;
export const LOCAL_APPS_MAX = 200;
export const LOCAL_APP_HTML_MAX_BYTES = 2_000_000;
export const LOCAL_APP_USES_MAX = 32;
export const LOCAL_APP_STATE_BYTES = 64 * 1024;
export const LOCAL_APP_STATE_KEYS_MAX = 100;

const CONNECTOR_REF = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;

function stripControlChars(raw: string): string {
  return Array.from(raw, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : ch;
  }).join("");
}

export function normalizeLocalAppName(raw: string): string {
  const cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim();
  return Array.from(cleaned).slice(0, LOCAL_APP_NAME_MAX).join("");
}

/**
 * Validates declared mini-app capabilities (`uses`): `"state"` or `"<connector>:<tool>"`.
 * Wildcards are refused so a mini-app can only invoke tools explicitly declared in its manifest.
 */
export function validateUses(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const entry = item.trim();
    if (!entry) continue;
    if (entry === "state") {
      if (!seen.has("state")) {
        seen.add("state");
        out.push("state");
      }
      continue;
    }
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const connector = entry.slice(0, colon).toLowerCase();
    const tool = entry.slice(colon + 1);
    if (!CONNECTOR_REF.test(connector) || !TOOL_NAME.test(tool) || tool.includes("*")) continue;
    const normalized = `${connector}:${tool}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
    if (out.length >= LOCAL_APP_USES_MAX) break;
  }
  return out;
}

export interface DeclaredConnectorUse {
  connectorRef: string;
  toolName: string;
}

/** Extracts declared `<connector>:<tool>` capabilities from `uses`. */
export function parseDeclaredConnectorUses(uses: readonly string[]): DeclaredConnectorUse[] {
  const parsed: DeclaredConnectorUse[] = [];
  const seen = new Set<string>();
  for (const entry of uses) {
    if (entry === "state") continue;
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const connectorRef = entry.slice(0, colon).toLowerCase();
    const toolName = entry.slice(colon + 1);
    if (!CONNECTOR_REF.test(connectorRef) || !TOOL_NAME.test(toolName)) continue;
    const key = `${connectorRef}:${toolName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ connectorRef, toolName });
  }
  return parsed;
}

export interface LocalAppVersionSummary {
  rev: number;
  sourceVersion: number | null;
  uses: string[];
  createdAt: string;
}

export interface LocalAppView {
  id: string;
  name: string;
  icon: string | null;
  sample: boolean;
  artifactId: string | null;
  channelId: string | null;
  threadId: string | null;
  agentId: string | null;
  agentName: string | null;
  ownerUserId: string | null;
  latestRev: number;
  activeRev: number;
  pinnedRev: number | null;
  versions: LocalAppVersionSummary[];
  uses: string[];
  chatExists: boolean;
  sourceExists: boolean;
  canChange: boolean;
  canPublish: boolean;
  site: AppSiteView | null;
  createdAt: string;
  updatedAt: string;
}

export interface LocalAppDocument {
  app: LocalAppView;
  rev: number;
  html: string;
  manifest: AppManifestV1;
  securityReport: AppScanReport | null;
  uses: string[];
  can: {
    state: boolean;
    connectors: boolean;
  };
}

export interface LocalAppRpcRequest {
  method: string;
  params?: Record<string, unknown>;
  /** True when triggered by recent user pointer/keyboard interaction inside the app frame. */
  engaged?: boolean;
}

export type LocalAppRpcErrorCode =
  | "forbidden"
  | "not_found"
  | "invalid_request"
  | "rate_limited"
  | "tool_not_declared"
  | "not_connected"
  | "agent_denied"
  | "engagement_required"
  | "sensitive_tool_refused"
  | "secret_refused"
  | "unknown_method"
  | "upstream_error";

export type LocalAppRpcResult =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: LocalAppRpcErrorCode; message: string } };

export type AppEnvironment = "draft" | "live";
export type AppVisibility = "private" | "workspace" | "invited" | "public";
export type AppPreset = "personal" | "shared" | "published" | "inbox" | "team";
export type AppAuthPolicy = "optional" | "required";
export type AppFindingSeverity = "block" | "warn";
export type AppLibrary = "three" | "chart";
export type AppFieldType = "string" | "number" | "boolean" | "date" | "json";

export interface AppCollectionManifest {
  name: string;
  preset: AppPreset;
  fields: Record<string, AppFieldType>;
  approvedWriteFields?: string[];
}
export interface AppManifestV1 {
  version: 1;
  description?: string;
  libs?: AppLibrary[];
  uses?: string[];
  collections?: AppCollectionManifest[];
  actions?: Array<{ name: string; label?: string; collection?: string }>;
}
export interface AppScanFinding {
  code: string;
  severity: AppFindingSeverity;
  message: string;
  line?: number;
  excerpt?: string;
}
export interface AppScanReport {
  scannerVersion: number;
  ok: boolean;
  blocked: boolean;
  findings: AppScanFinding[];
  htmlSha256: string;
  scannedAt: string;
}
export interface AppPrincipal {
  kind: "member" | "external";
  appUserId: string;
  memberUserId: string | null;
  email: string | null;
  name: string | null;
  role: "user" | "admin";
  team: boolean;
}
export interface AppSiteView {
  appId: string;
  slug: string | null;
  visibility: AppVisibility;
  authPolicy: AppAuthPolicy;
  allowAnonInbox: boolean;
  searchable: boolean;
  currentReleaseId: string | null;
  currentRelease: AppReleaseView | null;
  accessEpoch: number;
  publishedAt: string | null;
  pausedAt: string | null;
  suspendedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface AppReleaseView {
  id: string;
  appId: string;
  n: number;
  rev: number;
  htmlSha256: string;
  manifest: AppManifestV1;
  scan: AppScanReport;
  scannerVersion: number;
  publishedByUserId: string | null;
  createdAt: string;
}
export interface AppCollectionView extends AppCollectionManifest {
  appId: string;
  env: AppEnvironment;
  approvedWriteFields: string[];
  recordsCount: number;
  bytesUsed: number;
  createdAt: string;
  updatedAt: string;
}
export interface AppRecordView {
  id: string;
  data: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
}
export interface AppErrorView {
  id: string;
  appId: string;
  releaseN: number | null;
  rev: number;
  fingerprint: string;
  message: string;
  stack: string | null;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
}
export interface AppBindingView {
  id: string;
  appId: string;
  triggerKind: "record_created" | "agent_trigger";
  collection: string | null;
  actionName: string | null;
  routineId: string | null;
  agentId: string | null;
  enabled: boolean;
  lastTriggeredAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface AppUserView {
  id: string;
  appId: string;
  kind: "member" | "external";
  memberUserId: string | null;
  email: string | null;
  name: string | null;
  role: "user" | "admin";
  blockedAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
}
export interface AppInviteView {
  id: string;
  appId: string;
  email: string | null;
  domain: string | null;
  invitedByUserId: string | null;
  acceptedAt: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}
export interface AppAccessEntry {
  subjectType: "user" | "role" | "channel";
  subjectId: string;
  role?: "use";
}
export type AppDbFilterOp = "eq" | "neq" | "lt" | "lte" | "gt" | "gte" | "in";
export interface AppDbFilter {
  field: string;
  op: AppDbFilterOp;
  value: unknown;
}
export interface AppDbListInput {
  filters?: AppDbFilter[];
  sort?: { field: string; direction?: "asc" | "desc" };
  cursor?: string | null;
  limit?: number;
}
export interface AppDbListResult {
  records: AppRecordView[];
  nextCursor: string | null;
}
export interface AppDbAggregateInput {
  op: "count" | "sum" | "avg" | "min" | "max";
  field?: string;
  groupBy?: string;
  filters?: AppDbFilter[];
}
export interface AppDbAggregateResult {
  value: number | null;
  groups?: Array<{ key: unknown; value: number | null }>;
}
export interface AppRuntimeEvent {
  orgId: string;
  appId: string;
  env: AppEnvironment;
  collection: string;
  rev: number;
}
export type AppHostAction =
  | "doug/state/get"
  | "doug/state/set"
  | "doug/state/keys"
  | "doug/state/delete"
  | "doug/connectors/list"
  | "doug/connectors/call"
  | "doug/db/list"
  | "doug/db/get"
  | "doug/db/create"
  | "doug/db/update"
  | "doug/db/delete"
  | "doug/db/aggregate"
  | "doug/db/subscribe"
  | "doug/db/unsubscribe"
  | "doug/auth/me"
  | "doug/auth/signIn"
  | "doug/auth/signOut"
  | "doug/route/get"
  | "doug/route/set"
  | "doug/route/push"
  | "doug/route/replace"
  | "doug/download"
  | "doug/agent/trigger"
  | "doug/agent/propose"
  | "doug/error";
export type AppGuestMessage = { dougbotApp: 1; token: string } & (
  | { type: "ready" | "engaged" }
  | { type: "rpc"; id: string; method: AppHostAction; params: Record<string, unknown>; engaged: boolean }
);
export type AppHostMessage = { dougbotAppHost: 1; token: string } & (
  | { type: "theme"; theme: "light" | "dark" }
  | { type: "event"; event: AppRuntimeEvent }
  | { type: "route"; path: string }
  | { type: "rpc:res"; id: string; ok: true; result: unknown }
  | { type: "rpc:res"; id: string; ok: false; error: { code: string; message: string } }
);
export interface AppHostOptions {
  appId: string;
  token: string;
  env: AppEnvironment;
  theme: "light" | "dark";
  locale: string;
  rpc: (
    request: LocalAppRpcRequest,
  ) => Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }>;
  onReady?: () => void;
  onRoute?: (path: string) => void;
}
export interface AppHostController {
  dispose(): void;
  setTheme(theme: "light" | "dark"): void;
  emit(event: AppRuntimeEvent): void;
  setRoute(path: string): void;
}

export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "app",
  "auth",
  "admin",
  "mail",
  "cdn",
  "static",
  "assets",
  "status",
  "docs",
  "help",
  "billing",
  "support",
  "doug",
  "dougbot",
  "agentes",
  "mcp",
  "oauth",
  "portal",
  "_doug",
  "localhost",
]);
export function normalizeAppSlug(slug: string): string {
  return slug.trim().toLowerCase();
}
export function isValidSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slug) && !slug.startsWith("xn--") && !RESERVED_SLUGS.has(slug);
}
