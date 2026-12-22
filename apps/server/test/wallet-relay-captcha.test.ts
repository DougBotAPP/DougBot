import { afterEach, describe, expect, test } from "bun:test";
import { type CaptchaAnswer, type CaptchaTask, createFakeCaptchaSolver } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { createDougWallet, walletCaptchaWay } from "@dougbot/engine";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

/** Site checks paid by Doug Wallet, on both sides (docs/adr/doug-0221-captcha-on-chosen-sites.md §7). */

const ORG = "0199c0de-0000-7000-8000-000000000001";
const task: CaptchaTask = { kind: "turnstile", url: "https://example.com/contato?cpf=1", siteKey: "0x4AAAAAAA" };

let pair: WalletRelayPair | undefined;
afterEach(async () => {
  const p = pair;
  pair = undefined;
  await p?.close();
});

async function relayed(
  answers: Parameters<typeof createFakeCaptchaSolver>[0] = [],
  options: { credits?: number; served?: boolean } = {},
) {
  const solver = createFakeCaptchaSolver(answers);
  const p = await createWalletRelayPair({
    credits: options.credits ?? 100,
    served: { captcha: () => options.served ?? true },
    services: { captcha: { solver: options.served === false ? null : solver } },
  });
  pair = p;
  const wallet = createDougWallet({
    mode: "relay",
    db: p.installation.db,
    media: p.installation.media,
    relay: p.installation.client,
    served: {},
  });
  await p.installation.media.balance(ORG);
  const charges = () => p.relay.db.select().from(schema.walletCharges);
  const holds = () => p.relay.db.select().from(schema.walletRelayHolds);
  return { p, solver, charges, holds, way: walletCaptchaWay({ wallet, house: null }) };
}

describe("through the relay", () => {
  test("a solved check is charged once at the provider's cost, sent without the page's query", async () => {
    const r = await relayed([
      async (): Promise<CaptchaAnswer> => {
        expect(await r.holds()).toHaveLength(1);
        return { status: "solved", token: "tok", costNanoUsd: 1_300_000 };
      },
    ]);
    const own = await r.way(ORG);
    expect(await own?.solve(task)).toEqual({ status: "solved", token: "tok", costNanoUsd: 1_300_000 });
    expect(r.solver.calls).toEqual([{ ...task, url: "https://example.com/contato" }]);
    expect((await r.charges()).map((c) => [c.service, c.costNanoUsd])).toEqual([["captcha", 1_300_000]]);
    expect(await r.holds()).toHaveLength(0);
  });

  test("what wasn't solved isn't charged, and its hold is let go", async () => {
    const r = await relayed([
      { status: "failed", reason: "unsolved", costNanoUsd: 2_000_000 },
      { status: "unknown", reason: "timeout" },
    ]);
    const way = await r.way(ORG);
    expect(await way?.solve(task)).toMatchObject({ status: "failed", reason: "unsolved" });
    expect(await way?.solve(task)).toEqual({ status: "unknown", reason: "timeout" });
    expect(await r.charges()).toHaveLength(0);
    expect(await r.holds()).toHaveLength(0);
  });

  test("no credits, or a relay without the key: no way here", async () => {
    const empty = await relayed([], { credits: 0 });
    expect(await empty.way(ORG)).toBeNull();
    await empty.p.close();
    pair = undefined;
    const off = await relayed([], { served: false });
    expect(await off.way(ORG)).toBeNull();
  });

  test("the relay believes no installation: persons' sites, odd tasks, too little credit and too many are refused", async () => {
    const r = await relayed([], { credits: 1 });
    const ask = (body: unknown) =>
      r.p.installation.client.request("captcha/solve", {
        method: "POST",
        org: ORG,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    for (const bad of [
      { ...task, url: "https://meu.inss.gov.br/" },
      { ...task, url: "http://example.com/" },
      { ...task, kind: "hcaptcha" },
      { ...task, siteKey: '"><' },
      null,
    ]) {
      expect((await ask(bad)).status).toBe(400);
    }
    // The fake's try may cost US$ 0.002, past the one credit there is.
    expect((await ask(task)).status).toBe(402);
    let last = 0;
    for (let i = 0; i < 6; i++) last = (await ask(task)).status;
    expect(last).toBe(429);
    expect(r.solver.calls).toHaveLength(0);
  });

  test("stopped while the relay works: over at once, its end unknown", async () => {
    const stop = new AbortController();
    const r = await relayed([
      async () => {
        stop.abort();
        await Bun.sleep(20);
        return { status: "solved", token: "tok", costNanoUsd: 1 };
      },
    ]);
    const way = await r.way(ORG);
    expect(await way?.solve(task, { signal: stop.signal })).toEqual({ status: "unknown", reason: "stopped" });
    await Bun.sleep(60);
  });
});

describe("on a server that reaches the wallet itself", () => {
  test("the house key answers and the workspace's wallet is charged; short of credits, nothing is sent", async () => {
    const r = await relayed();
    const { media, charges, db } = r.p.relay;
    const house = createFakeCaptchaSolver();
    const wallet = createDougWallet({ mode: "direct", db, media, charges, served: { captcha: () => true } });
    const way = await walletCaptchaWay({ wallet, house })(ORG);
    expect(await way?.solve(task)).toMatchObject({ status: "solved" });
    expect((await r.charges()).map((c) => [c.wallet, c.service])).toEqual([[ORG, "captcha"]]);
    await charges.hold({ id: crypto.randomUUID(), wallet: ORG, credits: 98, ttlMs: 60_000 });
    expect(await way?.solve(task)).toEqual({ status: "failed", reason: "balance", costNanoUsd: 0 });
    expect(house.calls).toHaveLength(1);
    // Without the house key there is no way at all.
    expect(await walletCaptchaWay({ wallet, house: null })(ORG)).toBeNull();
  });
});
