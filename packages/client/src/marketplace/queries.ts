import { type QueryClient, useMutation, useQuery } from "@tanstack/react-query";
import { useApiMutation, useApiQuery } from "../api/api-hooks";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { invalidate, keys } from "../api/keys";
import type {
  ImportMarketplaceBotInput,
  ImportMarketplaceSkillInput,
  ImportSharedMarketplaceItemInput,
  InstallMarketplaceOperationInput,
  MarketplaceCatalogQuery,
  PublishMarketplaceBotInput,
  PublishMarketplaceSkillInput,
  PublishMarketplaceVersionInput,
} from "./types";

/**
 * React Query hooks for the Marketplace of Bots and Skills (docs/adr/doug-0114-marketplace-bots-skills.md). A refused
 * write is said by the screen that asked, in the Marketplace's own words (`silent`).
 */

export function useMarketplaceCatalog(orgId: string, query?: MarketplaceCatalogQuery, enabled = true) {
  const api = useApi();
  const filters = {
    kind: query?.kind ?? "all",
    category: query?.category ?? "",
    q: query?.q ?? "",
    locale: query?.locale ?? "",
  };
  return useQuery({
    queryKey: [...keys.marketplace(orgId), filters] as const,
    queryFn: () => api.marketplace.catalog(orgId, query),
    enabled: Boolean(orgId) && enabled,
    staleTime: 30_000,
  });
}

export function useMarketplaceBotPublishPreview(orgId: string, agentId: string | null | undefined, enabled = true) {
  return useApiQuery(
    [...keys.marketplace(orgId), "publish-preview", agentId ?? ""] as const,
    (api) => api.marketplace.previewBotPublish(orgId, agentId as string),
    { enabled: Boolean(orgId) && Boolean(agentId) && enabled },
  );
}

const isAgentDetailKey = (queryKey: readonly unknown[]) => queryKey[4] === "detail";
const isAgentSyncKey = (queryKey: readonly unknown[]) => queryKey[4] === "detail" || queryKey[4] === "memory";
const isOrgSyncSkillKey = (queryKey: readonly unknown[]) =>
  queryKey.length === 3 || queryKey[3] === "one" || queryKey[3] === "agent";

export function invalidateMarketplaceSkillImport(qc: QueryClient, orgId: string, touchedAgentIds: Iterable<string>) {
  void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
  void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
  void qc.invalidateQueries({ queryKey: keys.team(orgId), exact: true });
  void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
  for (const agentId of touchedAgentIds) {
    void qc.invalidateQueries({ queryKey: keys.agentSkills(orgId, agentId), exact: true });
  }
}

export function invalidateMarketplaceListingChange(qc: QueryClient, orgId: string) {
  void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
  void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
  void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
  void qc.invalidateQueries({ queryKey: keys.agentPages(orgId), predicate: (q) => isAgentDetailKey(q.queryKey) });
}

export function invalidateMarketplaceOrgSync(qc: QueryClient, orgId: string) {
  void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
  void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
  void qc.invalidateQueries({ queryKey: keys.team(orgId), exact: true });
  void qc.invalidateQueries({ queryKey: keys.agentPages(orgId), predicate: (q) => isAgentSyncKey(q.queryKey) });
  void qc.invalidateQueries({ queryKey: keys.skills(orgId), predicate: (q) => isOrgSyncSkillKey(q.queryKey) });
}

export function invalidateMarketplaceSkillAutoUpdate(qc: QueryClient, orgId: string, skillId: string) {
  void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
  void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
  void qc.invalidateQueries({ queryKey: keys.skill(orgId, skillId), exact: true });
}

export function useImportMarketplaceBot(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ itemId, input }: { itemId: string; input?: ImportMarketplaceBotInput }) =>
      api.marketplace.importBot(orgId, itemId, input),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.team(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.agentSkills(orgId, result.agent.id), exact: true });
    },
  }));
}

/** Installs an operation's whole team; the agents, routines and sidebar change at once. */
export function useInstallMarketplaceOperation(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ itemId, input }: { itemId: string; input: InstallMarketplaceOperationInput }) =>
      api.marketplace.installOperation(orgId, itemId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.team(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.routines(orgId) });
      void qc.invalidateQueries({ queryKey: keys.sidebarView(orgId) });
    },
  }));
}

export function useImportMarketplaceSkill(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ itemId, input }: { itemId: string; input?: ImportMarketplaceSkillInput }) =>
      api.marketplace.importSkill(orgId, itemId, input),
    onSuccess: (result, variables) => {
      const touched = new Set([
        ...(variables.input?.agentIds ?? []),
        ...result.assignedAgentIds,
        ...result.alreadyAssignedAgentIds,
      ]);
      invalidateMarketplaceSkillImport(qc, orgId, touched);
    },
  }));
}

export function usePublishMarketplaceBot(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (input: PublishMarketplaceBotInput) => api.marketplace.publishBot(orgId, input),
    onSuccess: () => invalidate(qc, keys.marketplace(orgId)),
  }));
}

export function usePublishMarketplaceSkill(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (input: PublishMarketplaceSkillInput) => api.marketplace.publishSkill(orgId, input),
    onSuccess: () => invalidate(qc, keys.marketplace(orgId)),
  }));
}

export function useDeleteMarketplaceListing(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (listingId: string) => api.marketplace.deleteListing(orgId, listingId),
    onSuccess: () => invalidateMarketplaceListingChange(qc, orgId),
  }));
}

/** Sends a listing to every DougBot server's Marketplace, once the feed's reviewers approve it. */
export function useSendMarketplaceToFeed(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (listingId: string) => api.marketplace.sendToFeed(orgId, listingId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) }),
  }));
}

export function usePublishMarketplaceVersion(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ listingId, input }: { listingId: string; input?: PublishMarketplaceVersionInput }) =>
      api.marketplace.publishVersion(orgId, listingId, input),
    onSuccess: () => invalidateMarketplaceListingChange(qc, orgId),
  }));
}

export function useSyncMarketplaceAgent(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (agentId: string) => api.marketplace.syncAgent(orgId, agentId),
    onSuccess: (_res, agentId) => {
      void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.team(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.agentDetail(orgId, agentId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.memory(orgId, agentId) });
      void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.agentSkills(orgId, agentId), exact: true });
    },
  }));
}

export function useSyncMarketplaceSkill(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (skillId: string) => api.marketplace.syncSkill(orgId, skillId),
    onSuccess: (_res, skillId) => {
      void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
      void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.skill(orgId, skillId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.team(orgId), exact: true });
    },
  }));
}

export function useSyncMarketplaceOrg(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: () => api.marketplace.syncAll(orgId),
    onSuccess: () => invalidateMarketplaceOrgSync(qc, orgId),
  }));
}

export function useSetMarketplaceAgentAutoUpdate(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ agentId, autoUpdate }: { agentId: string; autoUpdate: boolean }) =>
      api.marketplace.setAgentAutoUpdate(orgId, agentId, autoUpdate),
    onSuccess: (_res, { agentId }) => {
      void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.agentDetail(orgId, agentId), exact: true });
    },
  }));
}

export function useSetMarketplaceSkillAutoUpdate(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ skillId, autoUpdate }: { skillId: string; autoUpdate: boolean }) =>
      api.marketplace.setSkillAutoUpdate(orgId, skillId, autoUpdate),
    onSuccess: (_res, { skillId }) => invalidateMarketplaceSkillAutoUpdate(qc, orgId, skillId),
  }));
}

/** A shared bot or skill's public page (doug-0114 addendum 2026-12-10): read without a session. */
export function useSharedMarketplaceItem(shareId: string) {
  return useApiQuery(["marketplace-share", shareId] as const, (api) => api.marketplace.shared(shareId), {
    enabled: Boolean(shareId),
    retry: false,
    staleTime: 60_000,
  });
}

/** The Marketplace's grid (doug-0114 addendum 2026-12-10): for people signed in (addendum 2026-12-11). */
export function usePublicMarketplace(locale: string, enabled = true) {
  return useApiQuery(["marketplace-public", locale] as const, (api) => api.marketplace.publicCatalog(locale), {
    enabled,
    staleTime: 5 * 60_000,
  });
}

/** One Marketplace item's page: open to all, its texts whole only for someone signed in. */
export function usePublicMarketplaceItem(itemId: string, locale: string) {
  return useApiQuery(
    ["marketplace-public", locale, itemId] as const,
    (api) => api.marketplace.publicItem(itemId, locale),
    { enabled: Boolean(itemId), retry: false, staleTime: 5 * 60_000 },
  );
}

/** "Copiar link" on a bot or a skill, or on a listing: the listing's link, made once. */
export function useShareMarketplace(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (target: { agentId: string } | { skillId: string } | { listingId: string }) =>
      "listingId" in target
        ? api.marketplace.shareListing(orgId, target.listingId)
        : api.marketplace.shareSource(orgId, target),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) }),
  }));
}

export function useUnshareMarketplace(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (listingId: string) => api.marketplace.unshareListing(orgId, listingId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) }),
  }));
}

/** Reports what a shared link shows, to whoever can take it down. */
export function useReportSharedMarketplace() {
  const api = useApi();
  return useMutation({ mutationFn: (shareId: string) => api.marketplace.reportShared(shareId) });
}

/** Adds a shared bot or skill to one of the person's workspaces. */
export function useImportSharedMarketplace() {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({
      orgId,
      shareId,
      input,
    }: {
      orgId: string;
      shareId: string;
      input?: ImportSharedMarketplaceItemInput;
    }) => api.marketplace.importShared(orgId, shareId, input),
    onSuccess: (_result, { orgId }) => {
      void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.team(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
    },
  }));
}

/** Adds a public Marketplace item to one of the person's workspaces (the Marketplace's own import). */
export function useImportPublicMarketplace() {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: async ({
      orgId,
      itemId,
      kind,
      locale,
    }: {
      orgId: string;
      itemId: string;
      kind: "bot" | "skill";
      locale?: string;
    }): Promise<{ kind: "bot"; agentId: string } | { kind: "skill" }> => {
      if (kind === "bot") {
        const done = await api.marketplace.importBot(orgId, itemId, { locale });
        return { kind: "bot", agentId: done.agent.id };
      }
      await api.marketplace.importSkill(orgId, itemId, { locale });
      return { kind: "skill" };
    },
    onSuccess: (_result, { orgId }) => {
      void qc.invalidateQueries({ queryKey: keys.marketplace(orgId) });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.team(orgId), exact: true });
      void qc.invalidateQueries({ queryKey: keys.skills(orgId), exact: true });
    },
  }));
}
