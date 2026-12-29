import { keys, routinesQuery } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { ToolsPage } from "@/pages/ToolsPage";

/** Ferramentas (docs/adr/doug-0055-redesign-vidro.md): every tool of the workspace as a tile. */
export const Route = createFileRoute("/org/$orgId/tools")({
  loader: ({ context: { queryClient, api }, params: { orgId }, cause }) => {
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined) return;
    const orgs = api.orgs;
    if (orgs?.overview) {
      void queryClient.prefetchQuery({
        queryKey: keys.overview(orgId),
        queryFn: () => orgs.overview(orgId),
        staleTime: 30_000,
      });
    }
    if (typeof api.routines?.list === "function") {
      void queryClient.prefetchQuery(routinesQuery(api, orgId));
    }
    const working = api.working;
    const taskManager = working?.taskManager;
    if (working && taskManager) {
      void queryClient.prefetchQuery({
        queryKey: [...keys.taskManager(orgId), null, false],
        queryFn: () => taskManager.call(working, orgId, undefined, false),
        staleTime: 1_000,
      });
    }
  },
  component: () => (
    <Main>
      <ToolsPage />
    </Main>
  ),
});
