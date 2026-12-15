export interface LocalAppVersionSummary {
  rev: number;
  sourceVersion: number | null;
  uses: string[];
  createdAt: string;
}

export interface LocalApp {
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
  canPublish?: boolean;
  site?: AppSiteView | null;
  createdAt: string;
  updatedAt: string;
}

export interface LocalAppDocument {
  app: LocalApp;
  rev: number;
  html: string;
  manifest?: AppManifestV1;
  securityReport?: AppScanReport | null;
  uses: string[];
  can: {
    state: boolean;
    connectors: boolean;
  };
}

export interface SaveLocalAppInput {
  manifest?: AppManifestV1;
  artifactId: string;
  name?: string;
}

export interface UpdateLocalAppInput {
  name?: string;
  pinnedRev?: number | null;
}

export interface LocalAppRpcRequest {
  method: string;
  params?: Record<string, unknown>;
  engaged?: boolean;
}

export type LocalAppRpcResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };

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

export interface SlugCheckResult {
  slug: string;
  available: boolean;
  reason: "invalid" | "taken" | null;
}

export interface ScanLocalAppInput {
  rev?: number;
  visibility?: AppVisibility;
  manifest?: AppManifestV1;
}

export interface PublishLocalAppInput {
  rev: number;
  htmlSha256: string;
  slug?: string;
  visibility?: AppVisibility;
  authPolicy?: AppAuthPolicy;
  allowAnonInbox?: boolean;
  searchable?: boolean;
  manifest?: AppManifestV1;
  acknowledgeWarnings?: boolean;
}

export interface RollbackLocalAppInput {
  releaseN: number;
  acknowledgeWarnings?: boolean;
}

export interface AppSessionSummary {
  id: string;
  appUserId: string;
  expiresAt: string;
  createdAt: string;
}

export interface AppUsersResponse {
  users: AppUserView[];
  invites: AppInviteView[];
  sessions: AppSessionSummary[];
}

export type AppPreviewDbOp = "list" | "get" | "create" | "update" | "delete" | "aggregate";

export interface AppPreviewDbRequest {
  collection: string;
  env?: AppEnvironment;
  id?: string;
  data?: Record<string, unknown>;
  ifVersion?: number;
  filters?: AppDbFilter[];
  sort?: { field: string; direction?: "asc" | "desc" };
  cursor?: string | null;
  limit?: number;
  aggregate?: AppDbAggregateInput;
}

export interface CreateAppInviteInput {
  email?: string;
  domain?: string;
}

export type PutAppBindingInput =
  | { id: string; enabled: boolean }
  | {
      triggerKind: "record_created" | "agent_trigger";
      collection?: string;
      actionName?: string;
      routineId: string;
    };

export interface RecordAppErrorInput {
  rev?: number;
  message: string;
  stack?: string | null;
}
