import type { InitiativeAction, ProactivityPatch, ProactivityView } from "@dougbot/ui/proactivity";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useMe } from "../api/boot-queries";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import { keys } from "../api/keys";
import { dougCentralKeys } from "../doug-central/queries";

export * from "@dougbot/ui/proactivity";

export interface ProactivityApi {
  get(orgId: string): Promise<ProactivityView>;
  update(orgId: string, patch: ProactivityPatch): Promise<ProactivityView>;
  act(orgId: string, input: InitiativeAction): Promise<ProactivityView>;
}

function proactivityOf({ proactivity }: ApiClient) {
  if (!proactivity) throw new ApiError(404, "proactivity.off", "This client has no proactivity settings");
  return proactivity;
}

const proactivityKey = (orgId: string, person: string | undefined) =>
  [...keys.org(orgId), "proactivity", person] as const;

export function useProactivity(orgId: string) {
  const api = useApi();
  const person = useMe().data?.user.id;
  return useQuery({
    queryKey: proactivityKey(orgId, person),
    queryFn: () => proactivityOf(api).get(orgId),
    enabled: !!orgId && !!person && Boolean(api.proactivity),
    staleTime: 60_000,
    retry: false,
  });
}

function useProactivityMutation<T>(orgId: string, send: (api: ProactivityApi, input: T) => Promise<ProactivityView>) {
  const api = useApi();
  const qc = useQueryClient();
  const queryKey = proactivityKey(orgId, useMe().data?.user.id);
  return useMutation({
    // Both writes replace the whole view. Apply them in order and discard any older read still in flight.
    scope: { id: queryKey.join(":") },
    mutationFn: (input: T) => send(proactivityOf(api), input),
    onSuccess: async (view) => {
      await qc.cancelQueries({ queryKey });
      qc.setQueryData(queryKey, view);
      void qc.invalidateQueries({ queryKey: dougCentralKeys.overview });
    },
  });
}

export function useUpdateProactivity(orgId: string) {
  return useProactivityMutation(orgId, (api, patch: ProactivityPatch) => api.update(orgId, patch));
}

export function useInitiativeAction(orgId: string) {
  return useProactivityMutation(orgId, (api, input: InitiativeAction) => api.act(orgId, input));
}

/** Persist a refusal right on the switch, even if the person closes the dialog or spends time adjusting access. */
export function useReviewChoice(orgId: string, reviewId: string, source: "mail" | "connectors", onError: () => void) {
  const api = useApi();
  const view = useProactivity(orgId);
  const save = useUpdateProactivity(orgId);
  const [picked, setPicked] = useState<{ orgId: string; reviewId: string }>();
  const prefs = view.data?.prefs;
  return {
    enabled: !prefs || (prefs.enabled && prefs.sources.includes(source)),
    pending: !!api.proactivity && (view.isLoading || save.isPending),
    on: picked?.orgId === orgId && picked.reviewId === reviewId,
    setOn: (on: boolean) => {
      setPicked(on ? { orgId, reviewId } : undefined);
      if (!on && api.proactivity)
        void save.mutateAsync({ declineReview: reviewId }).catch(() => {
          onError();
        });
    },
  };
}
