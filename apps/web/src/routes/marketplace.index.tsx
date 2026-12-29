import { keys, type Me } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { requireUser } from "@/app/guards";
import { PublicMarketplacePage } from "@/pages/PublicMarketplacePage";

/**
 * The Marketplace's grid on the site (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-11): for people
 * signed in, who sign in first and come back. One item's page (`/marketplace/<id>`) stays open to all.
 */
export const Route = createFileRoute("/marketplace/")({
  beforeLoad: ({ context, location }) => requireUser(context, location.href),
  loader: ({ context: { queryClient, api }, cause }) => {
    const marketplace = api.marketplace;
    if (cause === "stay" || !marketplace?.publicCatalog) return;
    const me = queryClient.getQueryData<Me | null>(keys.me);
    if (!me) return;
    const locale = (typeof document !== "undefined" && document.documentElement.lang) || me.user.locale || "en";
    void queryClient.prefetchQuery({
      queryKey: ["marketplace-public", locale] as const,
      queryFn: () => marketplace.publicCatalog(locale),
      staleTime: 5 * 60_000,
    });
  },
  component: PublicMarketplacePage,
});
