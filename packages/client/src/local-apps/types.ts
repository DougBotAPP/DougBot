import type {
  AppAuthPolicy,
  AppDbAggregateInput,
  AppDbFilter,
  AppEnvironment,
  AppInviteView,
  AppManifestV1,
  AppScanReport,
  AppSiteView,
  AppUserView,
  AppVisibility,
  LocalAppVersionSummary,
} from "@dougbot/tokens/local-apps";

export * from "@dougbot/tokens/local-apps";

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

export type LocalAppRpcResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };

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
