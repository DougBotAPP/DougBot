import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMe } from "../api/boot-queries";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import type { CentralCouncil, CouncilBoard, StartCouncil } from "../lib/doug-council";
import { DOUG_CENTRAL_REFRESH_MS, dougCentralKeys } from "./queries";

const councilKey = (person: string | undefined) => [...dougCentralKeys.all, "councils", person] as const;
function council(api: ApiClient) {
  if (!api.dougCouncil) throw new ApiError(404, "doug_central.off", "This client has no Council");
  return api.dougCouncil;
}

export function useDougCouncil(enabled = true) {
  const api = useApi();
  const person = useMe().data?.user.id;
  return useQuery({
    queryKey: councilKey(person),
    queryFn: () => council(api).read(),
    enabled: enabled && !!person,
    retry: false,
    refetchInterval: ({ state }) =>
      state.data?.councils.some((c) => c.status === "running" || c.status === "queued")
        ? 3000
        : DOUG_CENTRAL_REFRESH_MS,
  });
}

function useCouncilChange<T>(
  change: (api: NonNullable<ApiClient["dougCouncil"]>, input: T) => Promise<CentralCouncil>,
) {
  const api = useApi();
  const client = useQueryClient();
  const queryKey = councilKey(useMe().data?.user.id);
  return useMutation({
    meta: { silent: true },
    mutationFn: (input: T) => change(council(api), input),
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey });
      let updated = false;
      client.setQueryData<CouncilBoard>(queryKey, (board) => {
        if (!board) return board;
        updated = true;
        return {
          ...board,
          councils: [result, ...board.councils.filter((c) => c.id !== result.id)].slice(0, 10),
        };
      });
      if (!updated) void client.invalidateQueries({ queryKey });
    },
    onError: () => client.invalidateQueries({ queryKey }),
  });
}

export function useStartDougCouncil() {
  return useCouncilChange((api, input: StartCouncil) => api.start(input));
}
export function useCancelDougCouncil() {
  return useCouncilChange((api, id: string) => api.cancel(id));
}
