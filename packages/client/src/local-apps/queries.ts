import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../api/context";
import type {
  AppAccessEntry,
  AppDbListResult,
  AppEnvironment,
  AppPreviewDbOp,
  AppPreviewDbRequest,
  CreateAppInviteInput,
  LocalApp,
  PublishLocalAppInput,
  PutAppBindingInput,
  RollbackLocalAppInput,
  SaveLocalAppInput,
  ScanLocalAppInput,
  UpdateLocalAppInput,
} from "./types";

/**
 * React Query hooks for installable Mini-Apps & Hosted DougBot Apps (docs/adr/doug-0133-mini-apps.md).
 */
export const localAppKeys = {
  all: (orgId: string) => ["org", orgId, "local-apps"] as const,
  list: (orgId: string) => ["org", orgId, "local-apps", "list"] as const,
  one: (orgId: string, appId: string) => ["org", orgId, "local-apps", "one", appId] as const,
  doc: (orgId: string, appId: string, rev?: number) =>
    ["org", orgId, "local-apps", "doc", appId, rev ?? "active"] as const,
  slugCheck: (orgId: string, slug: string, appId?: string) =>
    ["org", orgId, "local-apps", "slug-check", slug, appId ?? ""] as const,
  releases: (orgId: string, appId: string) => ["org", orgId, "local-apps", "releases", appId] as const,
  access: (orgId: string, appId: string) => ["org", orgId, "local-apps", "access", appId] as const,
  collections: (orgId: string, appId: string, env?: AppEnvironment) =>
    ["org", orgId, "local-apps", "collections", appId, ...(env ? [env] : [])] as const,
  records: (orgId: string, appId: string, env: AppEnvironment, collection: string) =>
    ["org", orgId, "local-apps", "records", appId, env, collection] as const,
  users: (orgId: string, appId: string) => ["org", orgId, "local-apps", "users", appId] as const,
  errors: (orgId: string, appId: string) => ["org", orgId, "local-apps", "errors", appId] as const,
  bindings: (orgId: string, appId: string) => ["org", orgId, "local-apps", "bindings", appId] as const,
};

export function applyLocalAppsEvent(qc: QueryClient, orgId: string, event: { type: string }) {
  if (event.type !== "local_apps.changed") return false;
  void qc.invalidateQueries({ queryKey: localAppKeys.all(orgId) });
  return true;
}

export function useLocalApps(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.list(orgId),
    queryFn: async () => (await api.localApps.list(orgId)).apps,
    enabled: Boolean(orgId) && enabled,
    staleTime: 15_000,
  });
}

export function useLocalApp(orgId: string, appId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.one(orgId, appId ?? ""),
    queryFn: async () => (await api.localApps.get(orgId, appId ?? "")).app,
    enabled: Boolean(orgId) && Boolean(appId) && enabled,
    staleTime: 15_000,
  });
}

export function useLocalAppDocument(orgId: string, appId: string | null | undefined, rev?: number, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.doc(orgId, appId ?? "", rev),
    queryFn: async () => (await api.localApps.document(orgId, appId ?? "", rev)).document,
    enabled: Boolean(orgId) && Boolean(appId) && enabled,
    staleTime: 15_000,
  });
}

export function useLocalAppSlugCheck(orgId: string, slug: string, appId?: string, enabled = true) {
  const api = useApi();
  const clean = slug.trim().toLowerCase();
  return useQuery({
    queryKey: localAppKeys.slugCheck(orgId, clean, appId),
    queryFn: () => api.localApps.slugCheck(orgId, clean, appId),
    enabled: Boolean(orgId) && clean.length > 0 && enabled,
    staleTime: 10_000,
  });
}

export function useLocalAppReleases(orgId: string, appId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.releases(orgId, appId ?? ""),
    queryFn: async () => (await api.localApps.releases(orgId, appId ?? "")).releases,
    enabled: Boolean(orgId) && Boolean(appId) && enabled,
    staleTime: 15_000,
  });
}

export function useLocalAppAccess(orgId: string, appId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.access(orgId, appId ?? ""),
    queryFn: async () => (await api.localApps.getAccess(orgId, appId ?? "")).entries,
    enabled: Boolean(orgId) && Boolean(appId) && enabled,
    staleTime: 15_000,
  });
}

export function useLocalAppCollections(
  orgId: string,
  appId: string | null | undefined,
  env?: AppEnvironment,
  enabled = true,
) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.collections(orgId, appId ?? "", env),
    queryFn: async () => (await api.localApps.collections(orgId, appId ?? "", env)).collections,
    enabled: Boolean(orgId) && Boolean(appId) && enabled,
    staleTime: 15_000,
  });
}

export function useLocalAppPreviewRecords(
  orgId: string,
  appId: string | null | undefined,
  env: AppEnvironment,
  collection: string | null | undefined,
  enabled = true,
) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.records(orgId, appId ?? "", env, collection ?? ""),
    queryFn: async () => {
      const res = await api.localApps.previewDb(orgId, appId ?? "", "list", {
        collection: collection ?? "",
        env,
        limit: 100,
      });
      return res.result as AppDbListResult;
    },
    enabled: Boolean(orgId) && Boolean(appId) && Boolean(collection) && enabled,
    staleTime: 10_000,
  });
}

export function useLocalAppUsers(orgId: string, appId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.users(orgId, appId ?? ""),
    queryFn: () => api.localApps.users(orgId, appId ?? ""),
    enabled: Boolean(orgId) && Boolean(appId) && enabled,
    staleTime: 15_000,
  });
}

export function useLocalAppErrors(orgId: string, appId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.errors(orgId, appId ?? ""),
    queryFn: async () => (await api.localApps.errors(orgId, appId ?? "")).errors,
    enabled: Boolean(orgId) && Boolean(appId) && enabled,
    staleTime: 10_000,
  });
}

export function useLocalAppBindings(orgId: string, appId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: localAppKeys.bindings(orgId, appId ?? ""),
    queryFn: async () => (await api.localApps.bindings(orgId, appId ?? "")).bindings,
    enabled: Boolean(orgId) && Boolean(appId) && enabled,
    staleTime: 15_000,
  });
}

export function useSaveLocalApp(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveLocalAppInput) => api.localApps.save(orgId, input),
    onSuccess: ({ app }) => {
      qc.setQueryData(localAppKeys.one(orgId, app.id), app);
      qc.setQueryData<LocalApp[]>(localAppKeys.list(orgId), (old) => {
        if (!old) return [app];
        const filtered = old.filter((item) => item.id !== app.id);
        return [app, ...filtered];
      });
      void qc.invalidateQueries({ queryKey: localAppKeys.list(orgId) });
    },
  });
}

export function useUpdateLocalApp(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ appId, input }: { appId: string; input: UpdateLocalAppInput }) =>
      api.localApps.update(orgId, appId, input),
    onSuccess: ({ app }) => {
      qc.setQueryData(localAppKeys.one(orgId, app.id), app);
      qc.setQueryData<LocalApp[]>(localAppKeys.list(orgId), (old) =>
        old ? old.map((item) => (item.id === app.id ? app : item)) : old,
      );
      void qc.invalidateQueries({ queryKey: ["org", orgId, "local-apps", "doc", app.id] });
    },
  });
}

export function useRemoveLocalApp(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (appId: string) => api.localApps.remove(orgId, appId),
    onSuccess: (_res, appId) => {
      qc.removeQueries({ queryKey: localAppKeys.one(orgId, appId) });
      qc.removeQueries({ queryKey: ["org", orgId, "local-apps", "doc", appId] });
      qc.setQueryData<LocalApp[]>(localAppKeys.list(orgId), (old) =>
        old ? old.filter((item) => item.id !== appId) : old,
      );
      void qc.invalidateQueries({ queryKey: localAppKeys.list(orgId) });
    },
  });
}

export function useRestoreStarterLocalApp(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (appId: string) => api.localApps.restoreStarter(orgId, appId),
    onSuccess: ({ app }) => {
      qc.setQueryData(localAppKeys.one(orgId, app.id), app);
      void qc.invalidateQueries({ queryKey: localAppKeys.list(orgId) });
    },
  });
}

export function useScanLocalApp(orgId: string, appId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: (input?: ScanLocalAppInput) => api.localApps.scan(orgId, appId, input),
  });
}

export function usePublishLocalApp(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PublishLocalAppInput) => api.localApps.publish(orgId, appId, input),
    onSuccess: ({ app }) => {
      qc.setQueryData(localAppKeys.one(orgId, app.id), app);
      qc.setQueryData<LocalApp[]>(localAppKeys.list(orgId), (old) =>
        old ? old.map((item) => (item.id === app.id ? app : item)) : old,
      );
      void qc.invalidateQueries({ queryKey: localAppKeys.releases(orgId, appId) });
      void qc.invalidateQueries({ queryKey: localAppKeys.collections(orgId, appId) });
    },
  });
}

export function useUnpublishLocalApp(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.localApps.unpublish(orgId, appId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: localAppKeys.one(orgId, appId) });
      void qc.invalidateQueries({ queryKey: localAppKeys.list(orgId) });
      void qc.invalidateQueries({ queryKey: localAppKeys.releases(orgId, appId) });
    },
  });
}

export function useRollbackLocalApp(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: RollbackLocalAppInput) => api.localApps.rollback(orgId, appId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: localAppKeys.one(orgId, appId) });
      void qc.invalidateQueries({ queryKey: localAppKeys.list(orgId) });
      void qc.invalidateQueries({ queryKey: localAppKeys.releases(orgId, appId) });
      void qc.invalidateQueries({ queryKey: localAppKeys.collections(orgId, appId) });
    },
  });
}

export function useUpdateLocalAppAccess(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (entries: AppAccessEntry[]) => api.localApps.updateAccess(orgId, appId, entries),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: localAppKeys.access(orgId, appId) });
      void qc.invalidateQueries({ queryKey: localAppKeys.one(orgId, appId) });
    },
  });
}

export function usePauseLocalApp(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (paused: boolean) => api.localApps.pause(orgId, appId, paused),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: localAppKeys.one(orgId, appId) });
      void qc.invalidateQueries({ queryKey: localAppKeys.list(orgId) });
    },
  });
}

export function useLocalAppPreviewDb(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ op, input }: { op: AppPreviewDbOp; input: AppPreviewDbRequest }) =>
      api.localApps.previewDb(orgId, appId, op, input),
    onSuccess: (_res, vars) => {
      if (vars.op === "create" || vars.op === "update" || vars.op === "delete") {
        void qc.invalidateQueries({
          queryKey: localAppKeys.records(orgId, appId, vars.input.env ?? "draft", vars.input.collection),
        });
        void qc.invalidateQueries({ queryKey: localAppKeys.collections(orgId, appId) });
      }
    },
  });
}

export function useCreateLocalAppInvite(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateAppInviteInput) => api.localApps.createInvite(orgId, appId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: localAppKeys.users(orgId, appId) });
    },
  });
}

export function useRevokeLocalAppSession(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) => api.localApps.revokeSession(orgId, appId, sessionId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: localAppKeys.users(orgId, appId) });
    },
  });
}

export function usePutLocalAppBinding(orgId: string, appId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PutAppBindingInput) => api.localApps.putBinding(orgId, appId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: localAppKeys.bindings(orgId, appId) });
    },
  });
}
