import { describe, expect, test } from "bun:test";
import {
  compactCredits,
  creditsPlace,
  hasWallet,
  lastTopup,
  ledgerKindWord,
  marginPercent,
  packBonus,
  sayablePrice,
  WALLET_LOW_CREDITS,
  type WalletServiceView,
  type WalletView,
  walletAlert,
  walletPace,
  walletRows,
  walletServiceOf,
  walletWorthBrl,
} from "../src/index";

// Doug Wallet's page in numbers (docs/adr/doug-0135-doug-wallet.md §9), shared by the web and the phone.

const s = (id: WalletServiceView["id"], over: Partial<WalletServiceView> = {}): WalletServiceView => ({
  id,
  served: true,
  on: true,
  paidBy: "wallet",
  monthCredits: 0,
  monthCalls: 0,
  price: null,
  ...over,
});
const packs: WalletView["packs"] = [
  { id: "a", brl: 30, credits: 3000 },
  { id: "b", brl: 100, credits: 10_500 },
  { id: "c", brl: 250, credits: 27_500, highlight: true },
  { id: "d", brl: 500, credits: 57_500 },
];
const month = (credits: number, other: WalletView["month"]["other"] = []) => ({
  since: "2026-12-01T00:00:00.000Z",
  credits,
  other,
});

describe("the month's rows", () => {
  test("sum to the total: phone calls join the house voice, an unknown id gets its own row, unserved left out", () => {
    const rows = walletRows({
      month: month(1000, [
        { service: "phone", credits: 100, calls: 3 },
        { service: "fax", credits: 50, calls: 1 },
      ]),
      services: [
        s("jev", { monthCredits: 800, monthCalls: 300 }),
        s("house-voice", { monthCredits: 50, monthCalls: 2 }),
        s("places", { served: false }),
        s("media", { served: false, monthCredits: 0 }),
      ],
    });
    expect(rows.map((r) => [r.id, r.credits, r.calls])).toEqual([
      ["jev", 800, 300],
      ["house-voice", 150, 5],
      ["other", 50, 1],
    ]);
    expect(rows.reduce((n, r) => n + r.credits, 0)).toBe(1000);
    expect(rows[0]?.share).toBeCloseTo(0.8);
  });

  test("a service no longer offered that spent this month still shows", () => {
    expect(
      walletRows({ month: month(10), services: [s("navigator", { served: false, monthCredits: 10 })] }),
    ).toHaveLength(1);
  });
});

test("worth, bonus, margin and the last top-up", () => {
  expect(walletWorthBrl({ balance: 24_380, packs })).toBeCloseTo(243.8);
  expect(walletWorthBrl({ balance: null, packs })).toBeNull();
  expect(walletWorthBrl({ balance: 5, packs: [] })).toBeNull();
  expect(packs.map((p) => packBonus(packs, p))).toEqual([0, 5, 10, 15]);
  expect(marginPercent({ creditsPerUsd: 1000, marginBps: 1500 })).toBe(15);
  expect(marginPercent({ creditsPerUsd: 1000, marginBps: 1250 })).toBe(12.5);
  const t = (id: string, status: "approved" | "pending", at: string) => ({
    id,
    pack: "a",
    amountBrl: 30,
    credits: 3000,
    status,
    createdAt: at,
    approvedAt: status === "approved" ? at : null,
  });
  expect(
    lastTopup({
      topups: [
        t("1", "approved", "2026-12-01T00:00:00Z"),
        t("2", "approved", "2026-12-03T00:00:00Z"),
        t("3", "pending", "2026-12-04T00:00:00Z"),
      ],
    })?.id,
  ).toBe("2");
  expect(lastTopup(null)).toBeNull();
});

test("the pace only with a week gone, some spend and some balance; never a guess", () => {
  const at = (day: number) => new Date(Date.UTC(2026, 11, day, 0, 0));
  expect(walletPace({ balance: 1000, month: month(700) }, at(5))).toBeNull();
  expect(walletPace({ balance: 1000, month: month(0) }, at(20))).toBeNull();
  expect(walletPace({ balance: 0, month: month(700) }, at(20))).toBeNull();
  // 700 in 7 days: 100 a day.
  expect(walletPace({ balance: 500, month: month(700) }, at(8))).toEqual({ unit: "days", count: 5 });
  expect(walletPace({ balance: 2100, month: month(700) }, at(8))).toEqual({ unit: "weeks", count: 3 });
  expect(walletPace({ balance: 9000, month: month(700) }, at(8))).toEqual({ unit: "months", count: 3 });
  expect(walletPace({ balance: 40_000, month: month(700) }, at(8))).toEqual({ unit: "year" });
});

test("running low or out (addendum 2026-12-06): under the server's line, never while the wallet is silent", () => {
  expect(walletAlert({ available: true, balance: 0 })).toBe("empty");
  expect(walletAlert({ available: true, balance: WALLET_LOW_CREDITS - 1 })).toBe("low");
  expect(walletAlert({ available: true, balance: WALLET_LOW_CREDITS })).toBeNull();
  expect(walletAlert({ available: false, balance: 0 })).toBeNull();
  expect(walletAlert({ available: true, balance: null })).toBeNull();
  expect(walletAlert(undefined)).toBeNull();
});

test("a ledger kind the apps don't know yet reads as a plain entry, the welcome credit by its word", () => {
  expect(ledgerKindWord("welcome")).toBe("welcome");
  expect(ledgerKindWord("topup")).toBe("topup");
  expect(ledgerKindWord("gift_from_the_future")).toBe("other");
});

test("prices said only in units the apps have words for; the wallet's presence and a service of it", () => {
  expect(sayablePrice({ unit: "minute", credits: 20 })).toBe(true);
  expect(sayablePrice({ unit: "million_tokens", credits: 300 })).toBe(false);
  expect(sayablePrice(null)).toBe(false);
  expect([hasWallet({ wallet: "relay" }), hasWallet({ wallet: null }), hasWallet(undefined)]).toEqual([
    true,
    false,
    false,
  ]);
  const view = { services: [s("jev"), s("speech", { served: false })] } as WalletView;
  expect(walletServiceOf(view, "jev")?.id).toBe("jev");
  expect(walletServiceOf(view, "speech")).toBeNull();
  expect(compactCredits(24_380, "en")).toBe("24K");
});

test("where buy credits leads: the wallet, Mídia on a server from before it, nowhere where there is no wallet", () => {
  expect(creditsPlace({ wallet: "direct", zimMedia: true })).toBe("wallet");
  // A relay that is away keeps the wallet's page, which says so itself.
  expect(creditsPlace({ wallet: "relay", zimMedia: false })).toBe("wallet");
  expect(creditsPlace({ zimMedia: true })).toBe("media");
  expect(creditsPlace({ wallet: null, zimMedia: false })).toBeNull();
  expect(creditsPlace({ wallet: null, zimMedia: true })).toBeNull();
  expect(creditsPlace({})).toBeNull();
  expect(creditsPlace(undefined)).toBeNull();
});
