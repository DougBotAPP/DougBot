import { createFileRoute } from "@tanstack/react-router";
import { useEffect } from "react";
import { useChannelsKept } from "@/chat/channel-keep-alive";
import { agentPanelSearch, threadSearch } from "@/lib/open-param";
import { DmPage } from "@/pages/DmPage";
import { requestRealtime } from "@/realtime/DeferredRealtimeProvider";

/** Direct message with a person (sidebar "Mensagens diretas"), drawn by the kept conversations as an agent's is. */
export const Route = createFileRoute("/org/$orgId/dm/person/$userId")({
  // As in a channel, a ready conversation can replace its skeleton immediately.
  pendingMinMs: 0,
  // `?m=<message>` opens the DM at that message (a search hit); `?thread=` is the one in its panel, `?agent=` the
  // agent's page there instead.
  validateSearch: (
    search: Record<string, unknown>,
  ): { m?: string } & ReturnType<typeof threadSearch> & ReturnType<typeof agentPanelSearch> => ({
    ...threadSearch(search),
    ...agentPanelSearch(search),
    ...(typeof search.m === "string" && search.m ? { m: search.m } : {}),
  }),
  loader: ({ context: { queryClient, api }, params: { orgId, userId } }) => {
    void import("@/lib/chat-route-prefetch").then((m) => m.prefetchDmRoute(queryClient, api, orgId, "person", userId));
  },
  component: function PersonDm() {
    const { userId } = Route.useParams();
    const { m } = Route.useSearch();
    const kept = useChannelsKept();
    useEffect(() => {
      requestRealtime();
    }, []);
    return kept ? null : <DmPage key={userId} target={{ userId }} focusMessageId={m} />;
  },
});
