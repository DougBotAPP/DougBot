import { type WalletRelayDeps, type WalletRelayHints, walletRelayRouter } from "./kit";

/**
 * Jev at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.4): `POST jev/systemone`, paid by the workspace's wallet.
 * Each route declares `requireOrg` on its own paths, checks `payable` before the provider is called, calls it with the
 * house key, charges what it cost with `deps.charges.charge` and answers what the provider answered.
 */
/** What this router needs beyond `WalletRelayDeps` (its house key, its client…), filled where the service is wired. */
export type WalletRelayJevDeps = Record<never, never>;

/** What `GET services` says of this router's services, by id (their cost per unit, their model). */
export function walletRelayJevHints(_deps: WalletRelayDeps): WalletRelayHints {
  return {};
}

export function walletRelayJevRoutes(_deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  return app;
}
