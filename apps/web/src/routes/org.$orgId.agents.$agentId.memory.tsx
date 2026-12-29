import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { MemoryPage } from "@/pages/MemoryPage";

/** An agent's memory; `?item=` opens it at one memory. */
export const Route = createFileRoute("/org/$orgId/agents/$agentId/memory")({
  loader: ({ context, params: { orgId, agentId }, cause }) => {
    if (cause === "stay" || !orgId || !agentId) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const { queryClient, api } = context;
    const memory = api.memory;
    if (memory?.list) {
      void queryClient.prefetchQuery({
        queryKey: keys.memory(orgId, agentId),
        queryFn: () => memory.list(orgId, agentId),
      });
    }
    const proposals = api.proposals;
    if (proposals?.list) {
      void queryClient.prefetchQuery({
        queryKey: keys.openProposals(orgId),
        queryFn: () => proposals.list(orgId, { status: "pending" }),
      });
    }
  },
  validateSearch: (search: Record<string, unknown>): { item?: string } => ({
    item: typeof search.item === "string" ? search.item : undefined,
  }),
  component: function Memory() {
    return (
      <Main>
        <MemoryPage agentId={Route.useParams().agentId} item={Route.useSearch().item} />
      </Main>
    );
  },
});
