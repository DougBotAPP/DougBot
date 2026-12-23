import type { DougColor } from "@dougbot/ui/brand/doug-colors";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMe } from "../api/boot-queries";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import { keys } from "../api/keys";
import type { Me } from "../api/types";
import {
  type DougCentralDecideInput,
  type DougCentralDelegateInput,
  type DougCentralOverview,
  type DougCentralPrefs,
  type MergedDougCentral,
  withoutDougCentralDecision,
} from "../lib/doug-central";
import { centralFollowUps, centralWorkspaces, withDougColor } from "../lib/doug-central-view";

/**
 * Doug Central (docs/adr/doug-0212-doug-central.md). Its keys are the person's, not one workspace's: they stay out of
 * `["org", orgId]`, which switching workspaces drops.
 */
export const dougCentralKeys = {
  all: ["doug-central"] as const,
  overview: ["doug-central", "overview"] as const,
  activity: ["doug-central", "activity"] as const,
  briefing: ["doug-central", "briefing"] as const,
};

/** How often the overview is read again while it is on screen: the workspaces' sockets are per workspace. */
export const DOUG_CENTRAL_REFRESH_MS = 30_000;

const dougCentralOf = (api: ApiClient) => {
  if (!api.dougCentral) throw new ApiError(404, "doug_central.off", "This client has no Doug Central");
  return api.dougCentral;
};

const overviewKey = (person: string | undefined) => [...dougCentralKeys.overview, person] as const;

export const useDougCentral = (options: { enabled?: boolean; refetchInterval?: number | false } = {}) => {
  const api = useApi();
  const person = useMe().data?.user.id;
  return useQuery({
    queryKey: overviewKey(person),
    queryFn: () => dougCentralOf(api).overview(),
    enabled: (options.enabled ?? true) && !!person,
    staleTime: 10_000,
    refetchInterval: options.refetchInterval ?? DOUG_CENTRAL_REFRESH_MS,
    retry: false,
  });
};

export function useCentralFollowUps(workspaces: MergedDougCentral["workspaces"], source: string) {
  const me = useMe().data;
  return me ? centralFollowUps(workspaces, source, new Set(centralWorkspaces(me).map((w) => w.id))) : [];
}

export const useDougCentralActivity = (enabled = true) => {
  const api = useApi();
  return useQuery({
    queryKey: dougCentralKeys.activity,
    queryFn: () => dougCentralOf(api).activity(),
    enabled,
    staleTime: 15_000,
    refetchInterval: DOUG_CENTRAL_REFRESH_MS,
    retry: false,
  });
};

/** The round's chapters; each one's audio is `useDougCentralAudioUrl`'s address, asked for only when played. */
export const useDougCentralBriefing = (enabled = true) => {
  const api = useApi();
  return useQuery({
    queryKey: dougCentralKeys.briefing,
    queryFn: () => dougCentralOf(api).briefing(),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
};

/** The address of one chapter's audio, or null on a client without Doug Central. */
export const useDougCentralAudioUrl = (orgId: string | null) => {
  const api = useApi();
  return orgId && api.dougCentral ? api.dougCentral.audioUrl(orgId) : null;
};

/** Automático's suggestion for a message: nothing is sent; the person confirms it (`routeSelection`). */
export const useDougCentralRoute = () => {
  const api = useApi();
  return useMutation({ mutationFn: (text: string) => dougCentralOf(api).route(text) });
};

export const useDispatchDougCentral = () => {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { orgIds: string[]; body: string; clientId?: string }) => dougCentralOf(api).dispatch(input),
    onSettled: () => qc.invalidateQueries({ queryKey: dougCentralKeys.overview }),
  });
};

/** Decides one decision in its own workspace; it leaves the triage at once and comes back if the server refuses. */
export const useDecideDougCentral = () => {
  const api = useApi();
  const qc = useQueryClient();
  const queryKey = overviewKey(useMe().data?.user.id);
  return useMutation({
    mutationFn: (input: DougCentralDecideInput) => dougCentralOf(api).decide(input),
    onMutate: async (input) => {
      await qc.cancelQueries({ queryKey });
      const before = qc.getQueryData<DougCentralOverview>(queryKey);
      qc.setQueryData(queryKey, withoutDougCentralDecision(before, input));
      return { before };
    },
    onError: (_error, _input, context) => {
      if (context?.before) qc.setQueryData(queryKey, context.before);
    },
    onSettled: (_data, _error, input) => {
      void qc.invalidateQueries({ queryKey });
      void qc.invalidateQueries({ queryKey: keys.approvals(input.orgId) });
    },
  });
};

/** Hands decisions to their workspaces' Dougs: one message per workspace. */
export const useDelegateDougCentral = () => {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: DougCentralDelegateInput) => dougCentralOf(api).delegate(input),
    onSettled: () => qc.invalidateQueries({ queryKey: dougCentralKeys.overview }),
  });
};

/** Turns Doug Central on or off, says no to its offer, or opens the apps in it; `GET /me` follows at once. */
export const useUpdateDougCentralPrefs = () => {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<DougCentralPrefs>) => dougCentralOf(api).setPrefs(patch),
    onSuccess: (prefs) => {
      qc.setQueryData<Me>(keys.me, (me) =>
        me
          ? {
              ...me,
              dougCentral: {
                ...prefs,
                shouldOffer: !prefs.enabled && !prefs.offerDismissed && (me.dougCentral?.shouldOffer ?? false),
              },
            }
          : me,
      );
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.me });
      void qc.invalidateQueries({ queryKey: dougCentralKeys.overview });
    },
  });
};

/**
 * Picks (or, with `null`, gives back the default of) one workspace's Doug color: the card wears it at once and goes back
 * if the server refuses; the others may move to stay apart once it answers.
 */
export const useSetDougCentralColor = () => {
  const api = useApi();
  const qc = useQueryClient();
  const queryKey = overviewKey(useMe().data?.user.id);
  return useMutation({
    mutationFn: ({ orgId, color }: { orgId: string; color: DougColor | null }) =>
      dougCentralOf(api).setColor(orgId, color),
    onMutate: async ({ orgId, color }) => {
      await qc.cancelQueries({ queryKey });
      const before = qc.getQueryData<DougCentralOverview>(queryKey);
      qc.setQueryData(queryKey, withDougColor(before, orgId, color));
      return { before };
    },
    onError: (_error, _input, context) => {
      if (context?.before) qc.setQueryData(queryKey, context.before);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: dougCentralKeys.all });
      void qc.invalidateQueries({ queryKey: keys.me });
    },
  });
};
