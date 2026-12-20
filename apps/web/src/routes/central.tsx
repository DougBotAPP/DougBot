import { createFileRoute } from "@tanstack/react-router";
import { requireUser } from "@/app/guards";
import { DougCentralPage } from "@/pages/DougCentralPage";

/**
 * `/central`, Doug Central (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18): the person's, outside any
 * workspace. `?ws=<orgId>` is that workspace's Doug's conversation inside it, one press from the rest.
 */
export const Route = createFileRoute("/central")({
  validateSearch: (search: Record<string, unknown>): { ws?: string } =>
    typeof search.ws === "string" && search.ws ? { ws: search.ws } : {},
  beforeLoad: async ({ context, location }) => {
    await requireUser(context, location.href);
  },
  component: function DougCentral() {
    const { ws } = Route.useSearch();
    const navigate = Route.useNavigate();
    return <DougCentralPage ws={ws ?? null} onWs={(orgId) => void navigate({ search: orgId ? { ws: orgId } : {} })} />;
  },
});
