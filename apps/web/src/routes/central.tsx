import { keys, type Me } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { requireUser } from "@/app/guards";
import { DougCentralPage } from "@/pages/DougCentralPage";

/**
 * `/central`, Doug Central (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18): the person's, outside any
 * workspace. `?ws=<orgId>` is that workspace's Doug's conversation inside it, one press from the rest.
 */
export const Route = createFileRoute("/central")({
  validateSearch: (search: Record<string, unknown>): { ws?: string; view?: "day" | "council" } => {
    if (typeof search.ws === "string" && search.ws) return { ws: search.ws };
    return search.view === "day" || search.view === "council" ? { view: search.view } : {};
  },
  beforeLoad: async ({ context, location }) => {
    await requireUser(context, location.href);
  },
  loader: ({ context: { queryClient, api }, cause }) => {
    const central = api.dougCentral;
    if (cause === "stay" || !central?.overview) return;
    const me = queryClient.getQueryData<Me | null>(keys.me);
    const person = me?.user.id;
    if (!person || !me.dougCentral) return;
    void queryClient.prefetchQuery({
      queryKey: ["doug-central", "overview", person] as const,
      queryFn: () => central.overview(),
      staleTime: 10_000,
      retry: false,
    });
  },
  component: function DougCentral() {
    const { ws, view } = Route.useSearch();
    const navigate = Route.useNavigate();
    return (
      <DougCentralPage
        ws={ws ?? null}
        onWs={(orgId) => void navigate({ search: orgId ? { ws: orgId } : {} })}
        view={view ?? "overview"}
        onView={(next) => void navigate({ search: next === "overview" ? {} : { view: next } })}
      />
    );
  },
});
