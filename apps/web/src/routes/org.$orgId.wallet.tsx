import { authConfigQuery, hasWallet } from "@dougbot/client";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { WalletPage } from "@/pages/WalletPage";

/**
 * Doug Wallet (docs/adr/doug-0135-doug-wallet.md §9): the workspace's credits and what they pay; `?topup=<id>` is a
 * top-up coming back from the checkout. A server with no wallet (`AuthConfig.wallet` null) has no such page.
 */
export const Route = createFileRoute("/org/$orgId/wallet")({
  loader: async ({ context }) => {
    if (!hasWallet(await context.queryClient.ensureQueryData(authConfigQuery(context.api)))) throw notFound();
    return null;
  },
  validateSearch: (search: Record<string, unknown>): { topup?: string } =>
    typeof search.topup === "string" && /^tp_[a-f0-9]{16}$/.test(search.topup) ? { topup: search.topup } : {},
  component: () => (
    <Main>
      <WalletPage />
    </Main>
  ),
});
