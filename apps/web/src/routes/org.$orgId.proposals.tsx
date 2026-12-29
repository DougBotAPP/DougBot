import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { ProposalsPage } from "@/pages/ProposalsPage";

export const Route = createFileRoute("/org/$orgId/proposals")({
  loader: ({ context, params: { orgId }, cause }) => {
    if (cause === "stay" || !orgId) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const proposals = context.api.proposals;
    if (!proposals?.list) return;
    void context.queryClient.prefetchQuery({
      queryKey: keys.proposals(orgId),
      queryFn: () => proposals.list(orgId),
    });
  },
  validateSearch: (search: Record<string, unknown>): { agent?: string; proposal?: string } => ({
    proposal: typeof search.proposal === "string" ? search.proposal : undefined,
    agent: typeof search.agent === "string" ? search.agent : undefined,
  }),
  component: function Proposals() {
    const { agent, proposal } = Route.useSearch();
    return (
      <Main>
        <ProposalsPage key={proposal} agentId={agent} proposalId={proposal} />
      </Main>
    );
  },
});
