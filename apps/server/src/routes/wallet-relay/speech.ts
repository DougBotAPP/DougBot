import { type WalletRelayDeps, type WalletRelayHints, walletRelayRouter } from "./kit";

/**
 * Speech at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.6): `POST speech/transcribe` and the WhatsApp agent's voice notes, `POST speech/speak`.
 * Each route declares `requireOrg` on its own paths, checks `payable` before the provider is called, calls it with the
 * house key, charges what it cost with `deps.charges.charge` and answers what the provider answered.
 */
/** What this router needs beyond `WalletRelayDeps` (its house key, its client…), filled where the service is wired. */
export type WalletRelaySpeechDeps = Record<never, never>;

/** What `GET services` says of this router's services, by id (their cost per unit, their model). */
export function walletRelaySpeechHints(_deps: WalletRelayDeps): WalletRelayHints {
  return {};
}

export function walletRelaySpeechRoutes(_deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  return app;
}
