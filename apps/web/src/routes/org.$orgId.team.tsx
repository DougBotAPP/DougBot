import { keys } from "@dougbot/client/boot";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { TeamPage } from "@/pages/TeamPage";
import { isTeamView, type TeamView } from "@/pages/team-views";

/**
 * Equipe: "Seu time agora" (docs/adr/doug-0017-agents-lean.md), and `?view=` the team's other views (list, chart,
 * map, setores, usage).
 */
export const Route = createFileRoute("/org/$orgId/team")({
  loader: ({ context: { queryClient, api }, params: { orgId }, cause }) => {
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined) return;
    const agents = api.agents;
    if (agents?.team) {
      void queryClient.prefetchQuery({
        queryKey: keys.team(orgId),
        queryFn: () => agents.team(orgId),
        staleTime: 15_000,
      });
    }
    const groups = api.agentGroups;
    if (groups?.list) {
      void queryClient.prefetchQuery({
        queryKey: keys.agentGroups(orgId),
        queryFn: () => groups.list(orgId),
        staleTime: 30_000,
      });
    }
  },
  validateSearch: (search: Record<string, unknown>): { view?: Exclude<TeamView, "now"> } =>
    isTeamView(search.view) && search.view !== "now" ? { view: search.view } : {},
  component: function Team() {
    const { view } = Route.useSearch();
    const navigate = useNavigate({ from: Route.fullPath });
    return (
      <Main>
        <TeamPage
          view={view ?? "now"}
          onView={(next) => void navigate({ search: next === "now" ? {} : { view: next }, replace: true })}
        />
      </Main>
    );
  },
});
