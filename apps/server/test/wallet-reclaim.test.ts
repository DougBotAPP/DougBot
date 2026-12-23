import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { walletRelayProof } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  type ReclaimDeps,
  reclaimByHand,
  reclaimWalletRelayCredits,
  relayWalletKey,
  resweepReclaimedCredits,
  setWalletRelayBlocked,
  walletRecoveryKey,
} from "@dougbot/engine";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

// A server installed again from nothing gets the credits its workspaces bought (docs/adr/doug-0135-doug-wallet.md,
// addendum 2026-12-23), and nobody else does.

const HOME = "https://doug.example.com";
const org = (n: number) => `0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b${n.toString(16).padStart(2, "0")}`;
const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);
const { walletRelayInstallations: rows } = schema;

let pair: WalletRelayPair;
afterEach(async () => {
  await pair?.close();
});

interface Server {
  id: string;
  secret: string;
  wallet(orgId: string): string;
}

/** An installation as the relay sees one: it registers, says its recovery key and reads a workspace's balance. */
async function install(publicUrl: string, orgs: string[], key?: string): Promise<Server> {
  const { app } = pair.relay;
  const made = (await (
    await app.request("/instances", { method: "POST", body: JSON.stringify({ publicUrl, version: "t" }) })
  ).json()) as { id: string; secret: string };
  const headers = { authorization: `Bearer ${made.id}.${made.secret}`, "x-dougbot-public-url": publicUrl };
  await app.request("/services", { headers: { ...headers, ...(key ? { "x-dougbot-recovery": key } : {}) } });
  for (const one of orgs)
    expect(
      (await app.request(`/wallet/v1/wallets/${one}/balance`, { headers: { ...headers, "x-dougbot-org": one } }))
        .status,
    ).toBe(200);
  return { ...made, wallet: (one) => relayWalletKey(made.id, one) };
}

/** The old server went quiet an hour ago, before the new one registers. */
const quiet = (server: Server) =>
  pair.relay.db
    .update(rows)
    .set({ lastSeenAt: new Date(Date.now() - 3600_000) })
    .where(eq(rows.id, server.id));

/** The address, answered by `server` (null: nothing there). */
const answeredBy = (server: Server | null, asked: string[] = []) =>
  (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    if (!server) return new Response("gone", { status: 502 });
    const nonce = url.split("/").pop() as string;
    return Response.json({ proof: walletRelayProof(createHash("sha256").update(server.secret).digest("hex"), nonce) });
  }) as typeof fetch;

const deps = (fetch: typeof globalThis.fetch): ReclaimDeps => ({ db: pair.relay.db, media: pair.relay.media, fetch });
const balance = (wallet: string) => pair.relay.media.balanceOf(wallet);

describe("credits after a server is installed again", () => {
  test("by its address: every old workspace's credits reach the first new one, once", async () => {
    pair = await createWalletRelayPair();
    const old = await install(HOME, [org(1), org(2)]);
    pair.relay.media.credit(old.wallet(org(1)), 9639);
    pair.relay.media.credit(old.wallet(org(2)), 10_091);
    await quiet(old);
    const fresh = await install(HOME, [org(3), org(4)]);
    const asked: string[] = [];
    expect(await reclaimWalletRelayCredits(deps(answeredBy(fresh, asked)))).toEqual([
      { from: old.id, to: fresh.id, credits: 19_730 },
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toStartWith(`${HOME}/api/wallet-relay-proof/`);
    expect([balance(fresh.wallet(org(3))), balance(fresh.wallet(org(4))), balance(old.wallet(org(1)))]).toEqual([
      19_730, 0, 0,
    ]);
    // Taken: nothing is asked or moved again, but a payment approved late still follows.
    const later = new Date(Date.now() + 3600_000);
    expect(await reclaimWalletRelayCredits(deps(answeredBy(fresh, asked)), later)).toEqual([]);
    expect(asked).toHaveLength(1);
    pair.relay.media.credit(old.wallet(org(1)), 500);
    expect(await resweepReclaimedCredits(deps(answeredBy(null)))).toHaveLength(1);
    expect(balance(fresh.wallet(org(3)))).toBe(20_230);
  });

  test("by its recovery key where the relay can't reach it, with nothing asked of the address", async () => {
    pair = await createWalletRelayPair();
    const url = "http://localhost:3000";
    const old = await install(url, [org(1)], KEY);
    const neighbour = await install(url, [org(5)], OTHER_KEY);
    for (const one of [old, neighbour]) {
      pair.relay.media.credit(one.wallet(org(one === old ? 1 : 5)), 3000);
      await quiet(one);
    }
    const fresh = await install(url, [org(2)], KEY);
    const asked: string[] = [];
    await reclaimWalletRelayCredits(deps(answeredBy(null, asked)));
    expect(asked).toEqual([]);
    expect(balance(fresh.wallet(org(2)))).toBe(3000);
    // Another person's server at the same made-up address keeps its own.
    expect(balance(neighbour.wallet(org(5)))).toBe(3000);
  });

  test("someone who registers another's address gets nothing, whoever answers there", async () => {
    pair = await createWalletRelayPair();
    const old = await install(HOME, [org(1)], KEY);
    pair.relay.media.credit(old.wallet(org(1)), 3000);
    await quiet(old);
    const thief = await install(HOME, [org(2)], OTHER_KEY);
    for (const [minutes, answer] of [
      [0, answeredBy(old)],
      [10, answeredBy(null)],
      [60, (async () => Response.json({ proof: "x".repeat(5000) })) as unknown as typeof fetch],
      [600, (async () => new Response(null, { status: 302, headers: { location: "/" } })) as unknown as typeof fetch],
    ] as const)
      expect(await reclaimWalletRelayCredits(deps(answer), new Date(Date.now() + minutes * 60_000))).toEqual([]);
    expect(balance(thief.wallet(org(2)))).toBe(0);
    expect(balance(old.wallet(org(1)))).toBe(3000);
  });

  test("a server still running, one cut off, another address or a lent host is never taken from", async () => {
    pair = await createWalletRelayPair();
    const running = await install(HOME, [org(1)], KEY);
    const cut = await install("https://cut.example.com", [org(1)], KEY);
    const elsewhere = await install("https://prod.example.com", [org(1)], KEY);
    const lent = await install("https://some-words.trycloudflare.com", [org(1)]);
    for (const one of [running, cut, elsewhere, lent]) {
      pair.relay.media.credit(one.wallet(org(1)), 3000);
      if (one !== running) await quiet(one);
    }
    await setWalletRelayBlocked(pair.relay.db, cut.id, true);
    for (const url of [
      HOME,
      "https://cut.example.com",
      "https://staging.example.com",
      "https://some-words.trycloudflare.com",
    ]) {
      const fresh = await install(url, [org(2)], url.includes("some-words") ? undefined : KEY);
      if (url === HOME) {
        // Seen after the new one registered: both are alive.
        await pair.relay.db
          .update(rows)
          .set({ lastSeenAt: new Date(Date.now() + 1000) })
          .where(eq(rows.id, running.id));
      }
      expect(await reclaimWalletRelayCredits(deps(answeredBy(fresh)))).toEqual([]);
    }
  });

  test("a proof that fails is asked again later, less and less, and a new recovery key starts over", async () => {
    pair = await createWalletRelayPair();
    const old = await install(HOME, [org(1)]);
    pair.relay.media.credit(old.wallet(org(1)), 3000);
    await quiet(old);
    const fresh = await install(HOME, [org(2)]);
    const asked: string[] = [];
    let at = Date.now();
    await reclaimWalletRelayCredits(deps(answeredBy(null, asked)), new Date(at));
    await reclaimWalletRelayCredits(deps(answeredBy(null, asked)), new Date(at + 30_000));
    expect(asked).toHaveLength(1);
    for (let i = 0; i < 12; i++) {
      at += 2 * 24 * 3600_000;
      await reclaimWalletRelayCredits(deps(answeredBy(null, asked)), new Date(at));
    }
    expect(asked).toHaveLength(8);
    await pair.relay.app.request("/services", {
      headers: { authorization: `Bearer ${fresh.id}.${fresh.secret}`, "x-dougbot-recovery": KEY },
    });
    expect(await reclaimWalletRelayCredits(deps(answeredBy(fresh)), new Date(at))).toHaveLength(1);
  });

  test("the wallet service away: nothing is marked, the next try moves them", async () => {
    pair = await createWalletRelayPair();
    const old = await install(HOME, [org(1)]);
    pair.relay.media.credit(old.wallet(org(1)), 3000);
    await quiet(old);
    const fresh = await install(HOME, [org(2)]);
    pair.relay.media.failNext(502);
    expect(await reclaimWalletRelayCredits(deps(answeredBy(fresh)))).toEqual([]);
    expect(await reclaimWalletRelayCredits(deps(answeredBy(fresh)), new Date(Date.now() + 120_000))).toHaveLength(1);
  });

  test("the operator joins two by hand, only the older one's to the newer one", async () => {
    pair = await createWalletRelayPair();
    const old = await install("https://before.example.com", [org(1)]);
    pair.relay.media.credit(old.wallet(org(1)), 3000);
    const fresh = await install("https://after.example.com", [org(2)]);
    expect(await reclaimByHand(deps(answeredBy(null)), fresh.id, old.id)).toBeNull();
    expect(await reclaimByHand(deps(answeredBy(null)), old.id, fresh.id)).toMatchObject({ credits: 3000 });
    expect(balance(fresh.wallet(org(2)))).toBe(3000);
  });

  test("an installation can never ask the wallet service for a move itself", async () => {
    pair = await createWalletRelayPair();
    const fresh = await install(HOME, [org(2)]);
    const res = await pair.relay.app.request(`/wallet/v1/wallets/${org(2)}/takeover`, {
      method: "POST",
      headers: { authorization: `Bearer ${fresh.id}.${fresh.secret}`, "x-dougbot-org": org(2) },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });
});

describe("the installation's side", () => {
  test("it sends its recovery key, kept as a hash, and answers with its own secret alone", async () => {
    pair = await createWalletRelayPair({ recoveryKey: KEY });
    await pair.installation.client.services();
    const [row] = await pair.relay.db.select().from(rows);
    expect(row?.recoveryHash).toBe(createHash("sha256").update(KEY).digest("hex"));
    expect(await pair.installation.client.prove("n".repeat(43))).toBe(
      walletRelayProof(row?.secretHash ?? "", "n".repeat(43)),
    );
  });

  test("with no identity yet it answers nothing and registers nothing", async () => {
    pair = await createWalletRelayPair();
    await pair.installation.db.delete(schema.instanceWalletRelay);
    expect(await pair.installation.client.prove("n".repeat(43))).toBeNull();
    expect(await pair.relay.db.select().from(rows)).toHaveLength(1);
  });

  test("the key comes from its own variable, else from the master secret", () => {
    const DOUGBOT_SECRET = "m".repeat(48);
    const derived = walletRecoveryKey({ DOUGBOT_SECRET });
    expect(derived).toMatch(/^[0-9a-f]{64}$/);
    const own = { WALLET_RECOVERY_KEY: "r".repeat(64) };
    expect(walletRecoveryKey({ DOUGBOT_SECRET, ...own })).not.toBe(derived);
    expect(walletRecoveryKey({ DOUGBOT_SECRET: "x".repeat(48), ...own })).toBe(
      walletRecoveryKey({ DOUGBOT_SECRET, ...own }),
    );
  });
});
