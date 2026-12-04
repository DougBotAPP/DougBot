import { type WalletRelayDeps, walletRelayRouter } from "./kit";

/**
 * Web search, page reading and places at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.7): `POST web/search`, `web/scrape`, `web/map`, `web/crawl`, `GET web/crawl/:id` and `POST places/search`.
 * Each route declares `requireOrg` on its own paths, checks `payable` before the provider is called, calls it with the
 * house key, charges what it cost with `deps.charges.charge` and answers what the provider answered.
 */
export function walletRelayWebRoutes(_deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  return app;
}
