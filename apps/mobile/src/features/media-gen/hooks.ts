import {
  MEDIA_IMAGE_POLL_MS,
  MEDIA_RUNNING_POLL_MS,
  type MediaGenerationView,
  mediaKeys,
  useApi,
} from "@dougbot/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useIsFocused } from "expo-router";

/**
 * One generation (docs/adr/doug-0011), asked again while it runs and the screen is focused: the server checks it with
 * the service and saves its file. It starts from the gallery's copy, so the screen opens at once.
 */
export function useMediaGeneration(orgId: string, id: string) {
  const api = useApi();
  const qc = useQueryClient();
  const focused = useIsFocused();
  return useQuery({
    queryKey: [...mediaKeys.all(orgId), "generation", id] as const,
    queryFn: async () => {
      if (!api.media) throw new Error("media.off");
      const g = await api.media.generation(orgId, id);
      // It just ended: the wallet and the gallery read it.
      if (g.status !== "running") void qc.invalidateQueries({ queryKey: mediaKeys.overview(orgId) });
      return g;
    },
    placeholderData: () => {
      for (const mine of [true, false]) {
        const hit = qc
          .getQueryData<MediaGenerationView[]>(mediaKeys.generations(orgId, mine))
          ?.find((g) => g.id === id);
        if (hit) return hit;
      }
      return undefined;
    },
    refetchInterval: (q) =>
      focused && q.state.data?.status === "running"
        ? q.state.data.kind === "image"
          ? MEDIA_IMAGE_POLL_MS
          : MEDIA_RUNNING_POLL_MS
        : false,
    retry: false,
  });
}
