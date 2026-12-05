import { afterEach, describe, expect, test } from "bun:test";
import { WalletRelayError } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import {
  createDougWallet,
  createJevJudge,
  createJevKey,
  createLocalKeyWrapper,
  type JevKey,
  jevCostOf,
  registerWalletRelay,
  relayWalletKey,
} from "@dougbot/engine";
import { WALLET_RELAY_JEV_LIMITS } from "../src/routes/wallet-relay/jev";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

// Jev at DougBot's wallet relay (docs/adr/doug-0135-doug-wallet.md §8.4): an installation's workspace pays its Jev from
// its own wallet, the relay calls with its own key and charges what the call cost, beside the answer.

let pair: WalletRelayPair | null = null;
afterEach(async () => {
  await pair?.close();
  pair = null;
});

const ORG = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
const USAGE = { input_tokens: 1200, output_tokens: 3 };
const ANSWER = { model: "jev-1.14", answers: { stop: { noul: 0.8 } }, usage: USAGE };
const REQUEST = {
  model: "jev-latest",
  state: { message: "para" },
  questions: { stop: { type: "noul", instructions: "Stop?", criteria: { true: "yes", false: "no" } } },
};

/** A fake TypeSafe: each call answered `answer()` (status and body), the requests kept. */
function typesafe(answer: () => { status: number; body?: unknown } = () => ({ status: 200 })) {
  const calls: { url: string; body: unknown; headers: Headers }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    const a = answer();
    return Response.json(a.body ?? (a.status < 300 ? ANSWER : { detail: {} }), { status: a.status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

/** The relay's own Jev key, on the relay's database. */
function houseKey(db: WalletRelayPair["relay"]["db"], fetch: typeof globalThis.fetch, envKey?: string): JevKey {
  const keyWrapper = createLocalKeyWrapper("wallet-relay-jev-test-".padEnd(48, "x"));
  return createJevKey({ db, keyWrapper, keyWrappers: [keyWrapper], envKey, fetch });
}

async function pairWith(o: { credits?: number; answer?: () => { status: number; body?: unknown }; own?: boolean }) {
  const ts = typesafe(o.answer);
  let key: JevKey | null = null;
  pair = await createWalletRelayPair({
    credits: o.credits ?? 0,
    served: { jev: () => key?.own() ?? false },
    services: {
      jev: {
        jevKey: {
          key: () => key?.key() ?? Promise.resolve(null),
          report: (...a) => key?.report(...a),
          usable: () => key?.usable() ?? false,
          own: () => key?.own() ?? false,
        },
        fetch: ts.fetch,
      },
    },
  });
  key = houseKey(pair.relay.db, ts.fetch, o.own === false ? undefined : "house-key");
  await key.ready();
  return { ts, pair, key };
}

const systemOne = (p: WalletRelayPair, body: unknown = REQUEST, org = ORG) =>
  p.installation.client.request("jev/systemone", { method: "POST", org, body: JSON.stringify(body) });
const charges = (p: WalletRelayPair) => p.relay.db.select().from(schema.walletCharges);
const installationId = async (p: WalletRelayPair) =>
  (await p.relay.db.select().from(schema.walletRelayInstallations))[0]?.id ?? "";

describe("POST jev/systemone", () => {
  test("an empty wallet is a 402 and Jev is never called", async () => {
    const { ts, pair: p } = await pairWith({ credits: 0 });
    const res = await systemOne(p);
    expect(res.status).toBe(402);
    expect((await WalletRelayError.from(res)).code).toBe("no_credit");
    expect(ts.calls).toEqual([]);
    expect(await charges(p)).toEqual([]);
  });

  test("an answer comes back as Jev gave it, and one charge waits for the workspace's wallet", async () => {
    const { ts, pair: p } = await pairWith({ credits: 100 });
    const res = await p.installation.client.request("jev/systemone", {
      method: "POST",
      org: ORG,
      body: JSON.stringify(REQUEST),
      headers: { "TypeSafe-Danger-Zone-Images": "true", "x-other": "dropped" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(ANSWER);
    expect(ts.calls).toHaveLength(1);
    expect(ts.calls[0]?.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(ts.calls[0]?.body).toEqual(REQUEST);
    expect(ts.calls[0]?.headers.get("authorization")).toBe("Bearer house-key");
    expect(ts.calls[0]?.headers.get("typesafe-danger-zone-images")).toBe("true");
    expect(ts.calls[0]?.headers.get("x-other")).toBeNull();
    const wallet = relayWalletKey(await installationId(p), ORG);
    expect(await charges(p)).toMatchObject([{ wallet, service: "jev", costNanoUsd: jevCostOf(USAGE), calls: 1 }]);
    // Sent on the workers' tick as one usage charge.
    expect(await p.relay.charges.settle()).toMatchObject({ batches: 1 });
    expect(p.relay.media.calls).toContain(`usage jev ${wallet}`);
  });

  test("a malformed request is the installation's: 400 and nothing charged", async () => {
    const { ts, pair: p } = await pairWith({ credits: 100, answer: () => ({ status: 422 }) });
    // Refused before Jev: not a request DougBot's features send.
    const bad = await systemOne(p, { model: "gpt-9", questions: {} });
    expect(bad.status).toBe(400);
    expect(ts.calls).toEqual([]);
    // Refused by Jev.
    const res = await systemOne(p);
    expect(res.status).toBe(400);
    expect((await WalletRelayError.from(res)).code).toBe("jev_rejected");
    expect(ts.calls).toHaveLength(1);
    expect(await charges(p)).toEqual([]);
  });

  test("our own key's outage is a 503 and nothing is charged", async () => {
    const { pair: p } = await pairWith({ credits: 100, answer: () => ({ status: 529 }) });
    const res = await systemOne(p);
    expect(res.status).toBe(503);
    expect((await WalletRelayError.from(res)).code).toBe("jev_unavailable");
    expect(await charges(p)).toEqual([]);
  });

  test("served only with a key of this server's own, and a uuid in x-dougbot-org", async () => {
    const { ts, pair: p } = await pairWith({ credits: 100, own: false });
    const res = await systemOne(p);
    expect(res.status).toBe(404);
    expect((await WalletRelayError.from(res)).code).toBe("service_off");
    const listed = await p.installation.client.services();
    expect(listed?.services.map((s) => s.id)).not.toContain("jev");
    const noOrg = await p.installation.client.request("jev/systemone", {
      method: "POST",
      body: JSON.stringify(REQUEST),
    });
    expect(noOrg.status).toBe(400);
    expect(ts.calls).toEqual([]);
  });

  test("another installation's workspace is never the one charged", async () => {
    const { pair: p } = await pairWith({ credits: 100 });
    await systemOne(p);
    const other = await registerWalletRelay(p.relay.db, { publicUrl: "https://other.example", version: "test" });
    const res = await p.relay.app.request("/jev/systemone", {
      method: "POST",
      headers: {
        authorization: `Bearer ${other.id}.${other.secret}`,
        "x-dougbot-org": ORG,
        "content-type": "application/json",
      },
      body: JSON.stringify(REQUEST),
    });
    expect(res.status).toBe(200);
    const mine = relayWalletKey(await installationId(p), ORG);
    const theirs = relayWalletKey(other.id, ORG);
    expect((await charges(p)).map((c) => c.wallet).sort()).toEqual([mine, theirs].sort());
    expect((await charges(p)).map((c) => c.wallet)).not.toContain(ORG);
  });

  test("its own limits per installation", async () => {
    const { ts, pair: p } = await pairWith({ credits: 100 });
    await systemOne(p);
    const id = await installationId(p);
    for (let i = 1; i < WALLET_RELAY_JEV_LIMITS.perMinute.limit; i++) {
      await p.relay.rateLimiter.consume(`wallet-relay:jev:m:${id}`, WALLET_RELAY_JEV_LIMITS.perMinute);
    }
    const res = await systemOne(p);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(ts.calls).toHaveLength(1);
  });

  test("GET services says Jev's price per input token", async () => {
    const { pair: p } = await pairWith({ credits: 1 });
    const listed = await p.installation.client.services();
    expect(listed?.services.find((s) => s.id === "jev")).toEqual({
      id: "jev",
      costNanoUsd: jevCostOf({ input_tokens: 1 }),
      unit: "input_token",
      model: "jev-latest",
    });
  });
});

describe("one installation never turns Jev off for the others", () => {
  /** Another installation, registered at the same relay, calling straight. */
  async function other(p: WalletRelayPair) {
    const them = await registerWalletRelay(p.relay.db, { publicUrl: "https://other.example", version: "test" });
    return () =>
      p.relay.app.request("/jev/systemone", {
        method: "POST",
        headers: {
          authorization: `Bearer ${them.id}.${them.secret}`,
          "x-dougbot-org": ORG,
          "content-type": "application/json",
        },
        body: JSON.stringify(REQUEST),
      });
  }

  for (const [what, refusal] of [
    ["a refused request (403)", { status: 403, body: { detail: { message: "model not allowed for this key" } } }],
    ["an error in credit words", { status: 400, body: { detail: { message: "insufficient credit balance" } } }],
    ["a 429 burst", { status: 429, body: { detail: { message: "slow down" } } }],
  ] as const) {
    test(`after ${what}, the server's own judge still answers and another installation still goes through`, async () => {
      let refuse = true;
      const {
        ts,
        pair: p,
        key,
      } = await pairWith({
        credits: 100,
        answer: () => (refuse ? refusal : { status: 200 }),
      });
      const first = await systemOne(p);
      expect([400, 429, 503]).toContain(first.status);
      refuse = false;
      // The server's own key memory never heard of it.
      expect(key.usable()).toBe(true);
      expect(await key.key()).toBe("house-key");
      const judge = createJevJudge({ key, fetch: ts.fetch, gateway: { recordExternalUsage: async () => null } });
      const answers = await judge.ask({
        orgId: "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c",
        kind: "stop_request",
        state: { message: "para" },
        questions: { stop: { type: "noul", instructions: "Stop?", criteria: { true: "yes", false: "no" } } },
      });
      expect(answers.stop?.noul).toBe(0.8);
      // Another installation's call goes through.
      expect((await (await other(p))()).status).toBe(200);
      // The installation that was refused waits on its own, without a call to Jev.
      const calls = ts.calls.length;
      const again = await systemOne(p);
      expect(again.status).toBe(refusal.status === 429 ? 429 : 503);
      expect(ts.calls.every((c) => c.headers.get("authorization") === "Bearer house-key")).toBe(true);
      expect(ts.calls.length).toBe(calls);
    });
  }

  test("an outage for everyone is still the key's", async () => {
    const { pair: p, key } = await pairWith({ credits: 100, answer: () => ({ status: 503 }) });
    for (let i = 0; i < 3; i++) expect((await systemOne(p)).status).toBe(503);
    expect(key.usable()).toBe(false);
  });

  test("only the models DougBot's features send are relayed", async () => {
    const { ts, pair: p } = await pairWith({ credits: 100 });
    const res = await systemOne(p, { ...REQUEST, model: "jev-1.14" });
    expect(res.status).toBe(400);
    expect(ts.calls).toEqual([]);
    expect((await systemOne(p, { ...REQUEST, model: "jev-preview" })).status).toBe(200);
  });
});

describe("end to end", () => {
  test("an installation's judgment reaches Jev through the relay, and one charge waits for its wallet", async () => {
    const { ts, pair: p } = await pairWith({ credits: 100 });
    const wallet = createDougWallet({
      mode: "relay",
      db: p.installation.db,
      media: p.installation.media,
      relay: p.installation.client,
      served: {},
    });
    const keyWrapper = createLocalKeyWrapper("installation-jev-test-".padEnd(48, "x"));
    // A self-hosted server with no Jev key of its own: the wallet answers.
    const key = createJevKey({ db: p.installation.db, keyWrapper, keyWrappers: [keyWrapper], wallet });
    expect((await key.view()).wallet).toBe(true);
    const recorded: { orgId: string; billedTo?: string; costNanoUsd?: number }[] = [];
    const judge = createJevJudge({
      key,
      gateway: {
        recordExternalUsage: async (u) => {
          recorded.push(u);
          return null;
        },
      },
    });
    const answers = await judge.ask({
      orgId: ORG,
      kind: "stop_request",
      state: { message: "para" },
      questions: { stop: { type: "noul", instructions: "Stop?", criteria: { true: "yes", false: "no" } } },
    });
    expect(answers.stop?.noul).toBe(0.8);
    expect(ts.calls).toHaveLength(1);
    expect(recorded).toMatchObject([{ orgId: ORG, billedTo: "wallet", costNanoUsd: jevCostOf(USAGE) }]);
    const id = await installationId(p);
    expect(await charges(p)).toMatchObject([{ wallet: relayWalletKey(id, ORG), service: "jev" }]);
    // The installation itself charges nothing.
    expect(await p.installation.db.select().from(schema.walletCharges)).toEqual([]);
  });
});
