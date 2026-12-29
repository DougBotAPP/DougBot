import { ApiError, keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { agentPanelSearch } from "@/lib/open-param";
import { ThreadPage } from "@/pages/ThreadPage";

/**
 * A thread: its context, its conversation and its controls (ADR 0029).
 * `?reply=true` focuses the composer; `?m=<message>` opens at that card
 * (Aprovações → "Esperando você em missões"); `?agent=` is the agent's page in its panel.
 */
export const Route = createFileRoute("/org/$orgId/threads/$threadId")({
  loader: ({ context, params: { orgId, threadId }, cause }) => {
    if (cause === "stay" || !orgId || !threadId) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const { queryClient, api } = context;
    const threads = api.threads;
    if (threads?.get) {
      void queryClient.prefetchQuery({
        queryKey: keys.threadInfo(orgId, threadId),
        queryFn: () => threads.get(orgId, threadId),
        staleTime: 15_000,
      });
    }
    const missions = api.missions;
    if (missions?.ofThread) {
      void queryClient.prefetchQuery({
        queryKey: keys.threadMission(orgId, threadId),
        queryFn: async () => {
          try {
            return await missions.ofThread(orgId, threadId);
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) return null;
            throw error;
          }
        },
        staleTime: 15_000,
      });
    }
  },
  validateSearch: (
    search: Record<string, unknown>,
  ): { reply?: boolean; m?: string } & ReturnType<typeof agentPanelSearch> => ({
    ...agentPanelSearch(search),
    ...(search.reply === true || search.reply === "true" ? { reply: true } : {}),
    ...(typeof search.m === "string" && search.m ? { m: search.m } : {}),
  }),
  component: function Thread() {
    const { reply, m } = Route.useSearch();
    return <ThreadPage threadId={Route.useParams().threadId} reply={reply} focusMessageId={m} />;
  },
});
