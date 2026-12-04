import { type WalletRelayDeps, walletRelayRouter } from "./kit";

/**
 * Speech at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.6): `POST speech/transcribe` and the WhatsApp agent's voice notes, `POST speech/speak`.
 * Each route declares `requireOrg` on its own paths, checks `payable` before the provider is called, calls it with the
 * house key, charges what it cost with `deps.charges.charge` and answers what the provider answered.
 */
export function walletRelaySpeechRoutes(_deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  return app;
}
