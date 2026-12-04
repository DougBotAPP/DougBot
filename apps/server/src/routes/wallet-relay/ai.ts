import { type WalletRelayDeps, type WalletRelayHints, walletRelayRouter } from "./kit";

/**
 * The reserve AI and the navigator at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.5): `POST ai/house/…` and `POST ai/navigator/…`.
 * Each route declares `requireOrg` on its own paths, checks `payable` before the provider is called, calls it with the
 * house key, charges what it cost with `deps.charges.charge` and answers what the provider answered.
 */
/** What this router needs beyond `WalletRelayDeps` (its house key, its client…), filled where the service is wired. */
export type WalletRelayAiDeps = Record<never, never>;

/** What `GET services` says of this router's services, by id (their cost per unit, their model). */
export function walletRelayAiHints(_deps: WalletRelayDeps): WalletRelayHints {
  return {};
}

export function walletRelayAiRoutes(_deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  return app;
}
