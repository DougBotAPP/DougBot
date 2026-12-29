import { authConfigQuery, keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { LocalAppsPage } from "@/pages/LocalAppsPage";

/** Workspace Mini-Apps gallery route (`/org/$orgId/apps`). */
export const Route = createFileRoute("/org/$orgId/apps/")({
  loader: ({ context, params: { orgId }, cause }) => {
    if (cause === "stay" || !orgId) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const { queryClient, api } = context;
    const localApps = api.localApps;
    if (!localApps?.list) return;
    const prefetch = (config: { localApps?: boolean } | undefined) => {
      if (config?.localApps !== true) return;
      void queryClient.prefetchQuery({
        queryKey: ["org", orgId, "local-apps", "list"] as const,
        queryFn: async () => (await localApps.list(orgId)).apps,
        staleTime: 15_000,
      });
    };
    const cached = queryClient.getQueryData<{ localApps?: boolean }>(keys.authConfig);
    if (cached !== undefined) {
      prefetch(cached);
      return;
    }
    if (!api.account?.authConfig) return;
    void queryClient
      .ensureQueryData(authConfigQuery(api))
      .then(prefetch)
      .catch(() => {});
  },
  component: function LocalAppsIndexRoute() {
    return (
      <Main>
        <LocalAppsPage />
      </Main>
    );
  },
});
