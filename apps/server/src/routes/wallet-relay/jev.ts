import { type WalletRelayDeps, walletRelayRouter } from "./kit";

/**
 * Jev at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.4): `POST jev/systemone`, paid by the workspace's wallet.
 * Each route declares `requireOrg` on its own paths, checks `payable` before the provider is called, calls it with the
 * house key, charges what it cost with `deps.charges.charge` and answers what the provider answered.
 */
export function walletRelayJevRoutes(_deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  return app;
}
