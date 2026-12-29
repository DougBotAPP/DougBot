import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { DashboardPage } from "@/pages/DashboardPage";

/** A widget opened in the board's side panel, from a notification or a link (ADR 0135 §14). */
function widgetSearch(search: Record<string, unknown>): { widget?: string } {
  const v = search.widget;
  return typeof v === "string" && v ? { widget: v } : {};
}

/** One dashboard; `?widget=<id>` opens that widget's panel. */
export const Route = createFileRoute("/org/$orgId/dashboards/$dashboardId")({
  loader: ({ context, params: { orgId, dashboardId }, cause }) => {
    if (cause === "stay" || !orgId) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const dashboards = context.api.dashboards;
    if (!dashboards) return;
    if (dashboardId && dashboards.get) {
      void context.queryClient.prefetchQuery({
        queryKey: keys.dashboard(orgId, dashboardId),
        queryFn: () => dashboards.get(orgId, dashboardId),
        staleTime: 30_000,
      });
    }
    if (dashboards.list) {
      void context.queryClient.prefetchQuery({
        queryKey: keys.dashboardList(orgId),
        queryFn: () => dashboards.list(orgId),
        staleTime: 30_000,
      });
    }
  },
  validateSearch: widgetSearch,
  component: function Page() {
    const { dashboardId } = Route.useParams();
    return (
      <Main>
        <DashboardPage key={dashboardId} dashboardId={dashboardId} />
      </Main>
    );
  },
});
