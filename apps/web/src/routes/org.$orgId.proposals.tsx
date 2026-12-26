import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { ProposalsPage } from "@/pages/ProposalsPage";

export const Route = createFileRoute("/org/$orgId/proposals")({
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
