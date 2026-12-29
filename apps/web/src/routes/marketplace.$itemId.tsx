import { keys, type Me } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { PublicMarketplaceItemPage } from "@/pages/PublicMarketplacePage";

/** One public Marketplace item (doug-0114 addendum 2026-12-10): `/marketplace/<id>`, the same id on every DougBot. */
export const Route = createFileRoute("/marketplace/$itemId")({
  loader: ({ context: { queryClient, api }, params: { itemId }, cause }) => {
    const marketplace = api.marketplace;
    if (cause === "stay" || !itemId || !marketplace?.publicItem) return;
    const me = queryClient.getQueryData<Me | null>(keys.me);
    const locale = (typeof document !== "undefined" && document.documentElement.lang) || me?.user.locale || "en";
    void queryClient.prefetchQuery({
      queryKey: ["marketplace-public", locale, itemId] as const,
      queryFn: () => marketplace.publicItem(itemId, locale),
      staleTime: 5 * 60_000,
      retry: false,
    });
  },
  component: function PublicItem() {
    return <PublicMarketplaceItemPage itemId={Route.useParams().itemId} />;
  },
});
