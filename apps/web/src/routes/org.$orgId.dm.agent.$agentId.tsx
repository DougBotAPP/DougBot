import { isPaidReturn } from "@dougbot/client/lib/billing";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useState } from "react";
import { ChannelSkeleton } from "@/chat/ChannelSkeleton";
import { LazyDmPage, loadDmPage, useChannelsKept } from "@/chat/channel-keep-alive";
// Keep dm-guide.css shared across both DM routes so Rolldown emits it as a standalone CSS chunk rather than inside
// DmPage's dynamic facade (which would create a chat -> DmPage -> chat chunk cycle with firstScreenOpens).
import "@/components/dm-guide.css";
import { agentPanelSearch, threadSearch } from "@/lib/open-param";
import { requestRealtime } from "@/realtime/DeferredRealtimeProvider";

const LazyAutoCall = lazy(() => import("@/live-voice/AutoCall").then((m) => ({ default: m.AutoCall })));

/**
 * Direct message with an agent (sidebar "Agentes"). Inside the workspace its page is drawn by the kept conversations
 * (`KeptChannels`, chat/channel-keep-alive.tsx), as a channel's; this route then draws only what goes over it.
 */
export const Route = createFileRoute("/org/$orgId/dm/agent/$agentId")({
  // As in a channel, a ready conversation can replace its skeleton immediately.
  pendingMinMs: 0,
  // `?m=<message>` opens the DM at that message (a search hit); `?paid`: back from paying for the workspace (the hold
  // banner says the payment is being confirmed), where a new workspace opens its right hand's DM (ADR 0137); `?thread=`
  // is the one in its panel, `?agent=` the agent's page there instead. `?call=<channelId>`: Doug Central's "Voz ao vivo"
  // (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18) starts a live call with the agent once the page opens.
  validateSearch: (
    search: Record<string, unknown>,
  ): { m?: string; paid?: true; call?: string } & ReturnType<typeof threadSearch> &
    ReturnType<typeof agentPanelSearch> => ({
    ...threadSearch(search),
    ...agentPanelSearch(search),
    ...(typeof search.m === "string" && search.m ? { m: search.m } : {}),
    ...(isPaidReturn(search) ? { paid: true as const } : {}),
    ...(typeof search.call === "string" && search.call ? { call: search.call } : {}),
  }),
  loader: ({ context: { queryClient, api }, params: { orgId, agentId } }) => {
    void loadDmPage();
    void import("@/lib/chat-route-prefetch").then((m) => m.prefetchDmRoute(queryClient, api, orgId, "agent", agentId));
  },
  component: function AgentDm() {
    const { agentId } = Route.useParams();
    const { m, call } = Route.useSearch();
    const navigate = Route.useNavigate();
    const kept = useChannelsKept();
    // Held past the address: the call's own dialogs stay once `?call=` is dropped from it.
    const [callIn] = useState(() => call ?? null);
    useEffect(() => {
      requestRealtime();
    }, []);
    return (
      <>
        {kept ? null : (
          <Suspense fallback={<ChannelSkeleton dm="agent" delayMs={0} />}>
            <LazyDmPage key={agentId} target={{ agentId }} focusMessageId={m} />
          </Suspense>
        )}
        {callIn && (
          <Suspense fallback={null}>
            <LazyAutoCall
              agentId={agentId}
              channelId={callIn}
              onStarted={() => void navigate({ search: ({ call: _call, ...rest }) => rest, replace: true })}
            />
          </Suspense>
        )}
      </>
    );
  },
});
