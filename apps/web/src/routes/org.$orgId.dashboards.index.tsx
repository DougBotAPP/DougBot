import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { DashboardsPage } from "@/pages/DashboardsPage";

/** Dashboards: the boards of widgets agents keep up to date, grouped by who sees them (ADR 0135). */
export const Route = createFileRoute("/org/$orgId/dashboards/")({
  loader: ({ context: { queryClient, api }, params: { orgId }, cause }) => {
    const dashboards = api.dashboards;
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined || !dashboards?.list) return;
    void queryClient.prefetchQuery({
      queryKey: keys.dashboardList(orgId),
      queryFn: () => dashboards.list(orgId),
      staleTime: 30_000,
    });
  },
  component: () => (
    <Main>
      <DashboardsPage />
    </Main>
  ),
});
