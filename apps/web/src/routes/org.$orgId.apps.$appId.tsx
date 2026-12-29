import { authConfigQuery, keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { LocalAppPage } from "@/pages/LocalAppPage";

/** Single Mini-App view inside the workspace shell (`/org/$orgId/apps/$appId`). */
export const Route = createFileRoute("/org/$orgId/apps/$appId")({
  loader: ({ context, params: { orgId, appId }, cause }) => {
    if (cause === "stay" || !orgId || !appId) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const { queryClient, api } = context;
    const localApps = api.localApps;
    if (!localApps) return;
    const prefetch = (config: { localApps?: boolean } | undefined) => {
      if (config?.localApps !== true) return;
      if (localApps.get) {
        void queryClient.prefetchQuery({
          queryKey: ["org", orgId, "local-apps", "one", appId] as const,
          queryFn: async () => (await localApps.get(orgId, appId)).app,
          staleTime: 15_000,
        });
      }
      if (localApps.document) {
        void queryClient.prefetchQuery({
          queryKey: ["org", orgId, "local-apps", "doc", appId, "active"] as const,
          queryFn: async () => (await localApps.document(orgId, appId)).document,
          staleTime: 15_000,
        });
      }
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
  component: function LocalAppRoute() {
    const { appId } = Route.useParams();
    return (
      <main className="shell__main">
        <LocalAppPage appId={appId} />
      </main>
    );
  },
});
