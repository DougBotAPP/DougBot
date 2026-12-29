import {
  mutationOptions,
  type QueryClient,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMe } from "../api/boot-queries";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import { keys } from "../api/keys";
import type { DougCentralTaskRef } from "../lib/doug-central-day";
import { DOUG_CENTRAL_REFRESH_MS, dougCentralKeys } from "./queries";

const days = [...dougCentralKeys.all, "day"] as const;

function dayApi(api: ApiClient) {
  if (!api.dougCentralDay) throw new ApiError(404, "doug_central.off", "This client has no Doug Central day");
  return api.dougCentralDay;
}

export const dougCentralDayQuery = (api: ApiClient, userId: string | undefined, from: string, to: string) =>
  queryOptions({
    queryKey: [...days, userId, from, to],
    queryFn: () => dayApi(api).read(from, to),
    staleTime: 10_000,
    refetchInterval: DOUG_CENTRAL_REFRESH_MS,
    retry: false,
  });

export function useDougCentralDay(from: string, to: string, enabled = true) {
  const api = useApi();
  const userId = useMe().data?.user.id;
  return useQuery({ ...dougCentralDayQuery(api, userId, from, to), enabled: enabled && !!userId });
}

export const completeDougCentralTaskMutation = (api: ApiClient, qc: QueryClient) =>
  mutationOptions({
    meta: { silent: true },
    mutationFn: (task: DougCentralTaskRef) => dayApi(api).completeTask(task),
    onSettled: async (_data, _error, { orgId, id }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: days }),
        qc.invalidateQueries({
          queryKey: keys.issues(orgId),
          predicate: (q) => {
            const part = q.queryKey[3];
            if (part === "list" || part === "unread" || part === "agenda") return true;
            if (part !== "one") return false;
            const cachedId = (q.state.data as { id?: string } | undefined)?.id;
            return cachedId === undefined || cachedId === id;
          },
        }),
        qc.invalidateQueries({ queryKey: keys.calendar(orgId) }),
      ]);
    },
  });

export function useCompleteDougCentralTask() {
  return useMutation(completeDougCentralTaskMutation(useApi(), useQueryClient()));
}
