import { fastMessagesQuery } from "@dougbot/client/core-queries";
import { isPaidReturn } from "@dougbot/client/lib/billing";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense, startTransition, useCallback, useEffect, useState } from "react";
import { agentPanelSearch, threadSearch } from "@/lib/open-param";
import { ChannelFastView } from "@/pages/ChannelFastView";
import { requestRealtime } from "@/realtime/DeferredRealtimeProvider";

const LazyChannelPage = lazy(() => import("@/pages/ChannelPage").then((m) => ({ default: m.ChannelPage })));

const channelPageState = { loaded: false };

const LazySessionAtMessage = lazy(() =>
  import("@/components/SessionAtMessage").then((m) => ({ default: m.SessionAtMessage })),
);

type PanelSearch = ReturnType<typeof threadSearch> & ReturnType<typeof agentPanelSearch>;

/**
 * A channel; `?m={messageId}` (from "Copiar link") opens it at that message;
 * `?adjust={threadId}` opens "Ajustar trecho" for that thread's range; `?thread=` is the one in its panel, `?agent=`
 * the agent's page there instead; `?paid`: back from paying for the workspace, which opens in #general (the hold
 * banner says the payment is being confirmed).
 */
export const Route = createFileRoute("/org/$orgId/c/$channelId")({
  pendingMs: 500,
  pendingMinMs: 0,
  validateSearch: (
    search: Record<string, unknown>,
  ): { m?: string; adjust?: string; paid?: true; session?: string } & PanelSearch => ({
    ...threadSearch(search),
    ...agentPanelSearch(search),
    ...(typeof search.m === "string" && search.m ? { m: search.m } : {}),
    ...(typeof search.adjust === "string" && search.adjust ? { adjust: search.adjust } : {}),
    ...(isPaidReturn(search) ? { paid: true as const } : {}),
    // An earlier session a push's message belongs to (docs/adr/doug-0068, addendum 2026-11-27): opened over the page.
    ...(typeof search.session === "string" && /^(first|[0-9a-f-]{36})$/i.test(search.session)
      ? { session: search.session }
      : {}),
  }),
  // What the channel opens with, all at once instead of one after another; a hover on a link starts it
  // too (`defaultPreload: "intent"`). Not awaited: the page shows at once and fills in. Only for a
  // channel I'm in (the server refuses the rest until I join).
  loader: ({ context: { queryClient, api }, params: { orgId, channelId } }) => {
    if (channelPageState.loaded) {
      void import("@/lib/chat-route-prefetch").then((m) => m.prefetchChannelRoute(queryClient, api, orgId, channelId));
      return;
    }
    void queryClient.prefetchQuery(fastMessagesQuery(api, orgId, channelId));
  },
  component: function Channel() {
    const { m, adjust, session } = Route.useSearch();
    const { channelId } = Route.useParams();
    const navigate = Route.useNavigate();
    const inTest = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT);
    const needsFull = inTest || channelPageState.loaded || Boolean(m || adjust || session);
    const [upgraded, setUpgraded] = useState(needsFull);
    const upgrade = useCallback(() => {
      channelPageState.loaded = true;
      requestRealtime();
      startTransition(() => setUpgraded(true));
    }, []);
    useEffect(() => {
      if (needsFull && !upgraded) upgrade();
    }, [needsFull, upgraded, upgrade]);
    const fastView = <ChannelFastView channelId={channelId} onUpgrade={upgrade} />;
    return (
      <>
        {upgraded ? (
          <Suspense fallback={fastView}>
            <LazyChannelPage channelId={channelId} focusMessageId={m} adjustThreadId={adjust} />
          </Suspense>
        ) : (
          fastView
        )}
        {session ? (
          <Suspense fallback={null}>
            <LazySessionAtMessage
              channelId={channelId}
              sessionId={session}
              messageId={m ?? null}
              onClose={() => void navigate({ search: (s) => ({ ...s, session: undefined }), replace: true })}
            />
          </Suspense>
        ) : null}
      </>
    );
  },
});
