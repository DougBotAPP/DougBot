import { keys } from "@dougbot/client/boot";
import { agentSearch } from "@dougbot/client/lib/agent-tabs";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { AgentPage } from "@/pages/AgentPage";

/**
 * The agent's page (docs/adr/doug-0017-agents-lean.md): with no `?tab=` it opens lean (who it is, how it is now, its
 * day); `?tab=` and `?sec=` (a section of Configurações) open Ajustes at that part, and `&brain=` a screen of "Quem
 * pensa". A `?sec=` alone, as older links have it, opens Configurações at that section.
 */
export const Route = createFileRoute("/org/$orgId/agents/$agentId/")({
  loader: ({ context: { queryClient, api }, params: { orgId, agentId }, cause }) => {
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined) return;
    const agents = api.agents;
    if (agents?.detail) {
      void queryClient.prefetchQuery({
        queryKey: keys.agentDetail(orgId, agentId),
        queryFn: () => agents.detail(orgId, agentId),
        staleTime: 15_000,
      });
    }
    const access = api.access;
    if (access?.get) {
      void queryClient.prefetchQuery({
        queryKey: keys.agentAccess(orgId, agentId),
        queryFn: () => access.get(orgId, agentId, { others: false }),
        staleTime: 15_000,
      });
    }
  },
  validateSearch: agentSearch,
  component: function Agent() {
    const { agentId } = Route.useParams();
    const { tab, sec, brain } = Route.useSearch();
    const navigate = useNavigate({ from: Route.fullPath });
    const shown = tab ?? (sec ? "settings" : undefined);
    return (
      <Main>
        <AgentPage
          agentId={agentId}
          tab={shown}
          section={sec}
          brainAt={brain}
          onNavigate={(next, section) =>
            void navigate({
              search: { tab: next, sec: section },
              // Between Ajustes' tabs the address changes in place; into Ajustes and back out is a step of its own.
              replace: shown !== undefined && next !== undefined,
              resetScroll: next === undefined || shown === undefined,
            })
          }
        />
      </Main>
    );
  },
});
