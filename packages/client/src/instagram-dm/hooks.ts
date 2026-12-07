import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { keys } from "../api/keys";
import type { InstagramCampaignInput, InstagramCampaignPatch, InstagramDmLogsFilter } from "./types";

type InstagramDmApi = NonNullable<ApiClient["instagramDm"]>;

function apiOf(api: ApiClient): InstagramDmApi {
  if (!api.instagramDm) throw new Error("Instagram DM API unavailable");
  return api.instagramDm;
}

function useInstagramDmRefresh(orgId: string) {
  const qc = useQueryClient();
  return useCallback(() => qc.invalidateQueries({ queryKey: keys.instagramDm(orgId) }), [qc, orgId]);
}

export function useInstagramDmOverview(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.instagramDmOverview(orgId),
    queryFn: () => apiOf(api).overview(orgId),
    enabled: enabled && Boolean(orgId) && Boolean(api.instagramDm),
  });
}

export function useInstagramAccountMedia(orgId: string, accountId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.instagramDmMedia(orgId, accountId ?? ""),
    queryFn: () => apiOf(api).listMedia(orgId, accountId ?? ""),
    enabled: enabled && Boolean(orgId) && Boolean(accountId) && Boolean(api.instagramDm),
  });
}

export function useInstagramDmCampaigns(orgId: string, accountId?: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.instagramDmCampaigns(orgId, accountId),
    queryFn: () => apiOf(api).listCampaigns(orgId, accountId),
    enabled: enabled && Boolean(orgId) && Boolean(api.instagramDm),
  });
}

export function useInstagramDmLogs(orgId: string, filter?: InstagramDmLogsFilter, enabled = true) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: keys.instagramDmLogs(orgId, filter),
    queryFn: ({ pageParam }) => apiOf(api).listLogs(orgId, { ...filter, before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: enabled && Boolean(orgId) && Boolean(api.instagramDm),
  });
}

export function useCreateInstagramCampaign(orgId: string) {
  const api = useApi();
  const refresh = useInstagramDmRefresh(orgId);
  return useMutation({
    mutationFn: (input: InstagramCampaignInput) => apiOf(api).createCampaign(orgId, input),
    onSuccess: () => void refresh(),
  });
}

export function useUpdateInstagramCampaign(orgId: string) {
  const api = useApi();
  const refresh = useInstagramDmRefresh(orgId);
  return useMutation({
    mutationFn: ({ campaignId, patch }: { campaignId: string; patch: InstagramCampaignPatch }) =>
      apiOf(api).updateCampaign(orgId, campaignId, patch),
    onSuccess: () => void refresh(),
  });
}

export function useDeleteInstagramCampaign(orgId: string) {
  const api = useApi();
  const refresh = useInstagramDmRefresh(orgId);
  return useMutation({
    mutationFn: (campaignId: string) => apiOf(api).deleteCampaign(orgId, campaignId),
    onSuccess: () => void refresh(),
  });
}

export function useDuplicateInstagramCampaign(orgId: string) {
  const api = useApi();
  const refresh = useInstagramDmRefresh(orgId);
  return useMutation({
    mutationFn: (campaignId: string) => apiOf(api).duplicateCampaign(orgId, campaignId),
    onSuccess: () => void refresh(),
  });
}

export function useResumeInstagramAccount(orgId: string) {
  const api = useApi();
  const refresh = useInstagramDmRefresh(orgId);
  return useMutation({
    mutationFn: (accountId: string) => apiOf(api).resumeAccount(orgId, accountId),
    onSuccess: () => void refresh(),
  });
}
