import { ApiError, enc, type Requester } from "../api/http";
import type {
  AppAccessEntry,
  AppBindingView,
  AppCollectionView,
  AppEnvironment,
  AppErrorView,
  AppInviteView,
  AppPreviewDbOp,
  AppPreviewDbRequest,
  AppReleaseView,
  AppScanReport,
  AppSiteView,
  AppUsersResponse,
  CreateAppInviteInput,
  LocalApp,
  LocalAppDocument,
  LocalAppRpcRequest,
  LocalAppRpcResponse,
  PublishLocalAppInput,
  PutAppBindingInput,
  RecordAppErrorInput,
  RollbackLocalAppInput,
  SaveLocalAppInput,
  ScanLocalAppInput,
  SlugCheckResult,
  UpdateLocalAppInput,
} from "./types";

const orgPath = (orgId: string) => `/api/app/organizations/${enc(orgId)}/local-apps`;
const appPath = (orgId: string, appId: string) => `${orgPath(orgId)}/${enc(appId)}`;

export interface LocalAppsApi {
  list(orgId: string): Promise<{ apps: LocalApp[] }>;
  get(orgId: string, appId: string): Promise<{ app: LocalApp }>;
  save(orgId: string, input: SaveLocalAppInput): Promise<{ app: LocalApp; created: boolean }>;
  update(orgId: string, appId: string, input: UpdateLocalAppInput): Promise<{ app: LocalApp }>;
  remove(orgId: string, appId: string): Promise<{ removed: true }>;
  restoreStarter(orgId: string, appId: string): Promise<{ app: LocalApp }>;
  document(orgId: string, appId: string, rev?: number): Promise<{ document: LocalAppDocument }>;
  rpc(orgId: string, appId: string, input: LocalAppRpcRequest): Promise<LocalAppRpcResponse>;
  slugCheck(orgId: string, slug: string, appId?: string): Promise<SlugCheckResult>;
  scan(orgId: string, appId: string, input?: ScanLocalAppInput): Promise<{ report: AppScanReport; rev: number }>;
  publish(
    orgId: string,
    appId: string,
    input: PublishLocalAppInput,
  ): Promise<{ release: AppReleaseView; app: LocalApp }>;
  unpublish(orgId: string, appId: string): Promise<{ unpublished: true }>;
  rollback(orgId: string, appId: string, input: RollbackLocalAppInput): Promise<{ release: AppReleaseView }>;
  releases(orgId: string, appId: string): Promise<{ releases: AppReleaseView[] }>;
  getAccess(orgId: string, appId: string): Promise<{ entries: AppAccessEntry[] }>;
  updateAccess(orgId: string, appId: string, entries: AppAccessEntry[]): Promise<{ site: AppSiteView | null }>;
  pause(orgId: string, appId: string, paused: boolean): Promise<{ site: AppSiteView | null }>;
  collections(orgId: string, appId: string, env?: AppEnvironment): Promise<{ collections: AppCollectionView[] }>;
  previewDb(
    orgId: string,
    appId: string,
    op: AppPreviewDbOp,
    input: AppPreviewDbRequest,
  ): Promise<{ ok: true; result: unknown }>;
  users(orgId: string, appId: string): Promise<AppUsersResponse>;
  createInvite(
    orgId: string,
    appId: string,
    input: CreateAppInviteInput,
  ): Promise<{ invite: AppInviteView; token: string }>;
  revokeSession(orgId: string, appId: string, sessionId: string): Promise<{ revoked: boolean }>;
  errors(orgId: string, appId: string): Promise<{ errors: AppErrorView[] }>;
  reportError(orgId: string, appId: string, input: RecordAppErrorInput): Promise<{ recorded: true }>;
  bindings(orgId: string, appId: string): Promise<{ bindings: AppBindingView[] }>;
  putBinding(orgId: string, appId: string, input: PutAppBindingInput): Promise<{ binding: AppBindingView }>;
}

export function createLocalAppsApi(request: Requester): LocalAppsApi {
  return {
    list: (orgId) => request<{ apps: LocalApp[] }>(orgPath(orgId)),
    get: (orgId, appId) => request<{ app: LocalApp }>(appPath(orgId, appId)),
    save: (orgId, input) => request<{ app: LocalApp; created: boolean }>(orgPath(orgId), { json: input }),
    update: (orgId, appId, input) =>
      request<{ app: LocalApp }>(appPath(orgId, appId), { method: "PATCH", json: input }),
    remove: (orgId, appId) => request<{ removed: true }>(appPath(orgId, appId), { method: "DELETE" }),
    restoreStarter: (orgId, appId) => request<{ app: LocalApp }>(`${appPath(orgId, appId)}/restore`, { json: {} }),
    document: (orgId, appId, rev) =>
      request<{ document: LocalAppDocument }>(`${appPath(orgId, appId)}/document`, {
        query: rev !== undefined ? { rev } : undefined,
      }),
    rpc: async (orgId, appId, input) => {
      try {
        return await request<LocalAppRpcResponse>(`${appPath(orgId, appId)}/rpc`, { json: input });
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, error: { code: error.code, message: error.message } };
        }
        throw error;
      }
    },
    slugCheck: (orgId, slug, appId) =>
      request<SlugCheckResult>(`${orgPath(orgId)}/slug-check`, {
        query: { slug, ...(appId ? { appId } : {}) },
      }),
    scan: (orgId, appId, input) =>
      request<{ report: AppScanReport; rev: number }>(`${appPath(orgId, appId)}/scan`, { json: input ?? {} }),
    publish: (orgId, appId, input) =>
      request<{ release: AppReleaseView; app: LocalApp }>(`${appPath(orgId, appId)}/publish`, { json: input }),
    unpublish: (orgId, appId) => request<{ unpublished: true }>(`${appPath(orgId, appId)}/unpublish`, { json: {} }),
    rollback: (orgId, appId, input) =>
      request<{ release: AppReleaseView }>(`${appPath(orgId, appId)}/rollback`, { json: input }),
    releases: (orgId, appId) => request<{ releases: AppReleaseView[] }>(`${appPath(orgId, appId)}/releases`),
    getAccess: (orgId, appId) => request<{ entries: AppAccessEntry[] }>(`${appPath(orgId, appId)}/access`),
    updateAccess: (orgId, appId, entries) =>
      request<{ site: AppSiteView | null }>(`${appPath(orgId, appId)}/access`, { method: "PATCH", json: { entries } }),
    pause: (orgId, appId, paused) =>
      request<{ site: AppSiteView | null }>(`${appPath(orgId, appId)}/pause`, { method: "PATCH", json: { paused } }),
    collections: (orgId, appId, env) =>
      request<{ collections: AppCollectionView[] }>(`${appPath(orgId, appId)}/collections`, {
        query: env ? { env } : undefined,
      }),
    previewDb: (orgId, appId, op, input) =>
      request<{ ok: true; result: unknown }>(`${appPath(orgId, appId)}/preview/db/${enc(op)}`, { json: input }),
    users: (orgId, appId) => request<AppUsersResponse>(`${appPath(orgId, appId)}/users`),
    createInvite: (orgId, appId, input) =>
      request<{ invite: AppInviteView; token: string }>(`${appPath(orgId, appId)}/invites`, { json: input }),
    revokeSession: (orgId, appId, sessionId) =>
      request<{ revoked: boolean }>(`${appPath(orgId, appId)}/sessions/${enc(sessionId)}`, { method: "DELETE" }),
    errors: (orgId, appId) => request<{ errors: AppErrorView[] }>(`${appPath(orgId, appId)}/errors`),
    reportError: (orgId, appId, input) =>
      request<{ recorded: true }>(`${appPath(orgId, appId)}/errors`, { json: input }),
    bindings: (orgId, appId) => request<{ bindings: AppBindingView[] }>(`${appPath(orgId, appId)}/bindings`),
    putBinding: (orgId, appId, input) =>
      request<{ binding: AppBindingView }>(`${appPath(orgId, appId)}/bindings`, { method: "PUT", json: input }),
  };
}
