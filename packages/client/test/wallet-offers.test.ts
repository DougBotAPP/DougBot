import { describe, expect, test } from "bun:test";
import { walletOffers } from "../src/wallet/logic";
import type { WalletServiceId, WalletServiceView } from "../src/wallet/types";

/** What the wallet's words may promise (docs/adr/doug-0135-doug-wallet.md): only what is served. */

const view = (served: WalletServiceId[]) => ({
  services: (["media", "house-voice", "gpt-live", "jev", "navigator", "speech", "web-search"] as const).map(
    (id) => ({ id, served: served.includes(id) }) as WalletServiceView,
  ),
});

describe("walletOffers", () => {
  test("a relay without calls or search offers neither", () => {
    expect(walletOffers(view(["media", "jev", "speech"]))).toEqual(["media", "speech", "jev"]);
  });

  test("calls are offered with either voice, once", () => {
    expect(walletOffers(view(["gpt-live"]))).toEqual(["calls"]);
    expect(walletOffers(view(["house-voice", "gpt-live"]))).toEqual(["calls"]);
  });

  test("nothing is promised before the wallet answered, nor for the navigator", () => {
    expect(walletOffers(undefined)).toEqual([]);
    expect(walletOffers(view(["navigator"]))).toEqual([]);
  });
});
