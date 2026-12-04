import { type WalletRelayDeps, walletRelayRouter } from "./kit";

/**
 * The voices at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.2, §8.3): `GET voice/house` (a socket) and GPT-Live's `POST voice/gpt-live/sessions`, `GET voice/gpt-live/sessions/:id/attach`.
 * Each route declares `requireOrg` on its own paths, checks `payable` before the provider is called, calls it with the
 * house key, charges what it cost with `deps.charges.charge` and answers what the provider answered.
 */
export function walletRelayVoiceRoutes(_deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  return app;
}
