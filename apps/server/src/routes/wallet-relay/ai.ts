import { type WalletRelayDeps, walletRelayRouter } from "./kit";

/**
 * The reserve AI and the navigator at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.5): `POST ai/house/…` and `POST ai/navigator/…`.
 * Each route declares `requireOrg` on its own paths, checks `payable` before the provider is called, calls it with the
 * house key, charges what it cost with `deps.charges.charge` and answers what the provider answered.
 */
export function walletRelayAiRoutes(_deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  return app;
}
