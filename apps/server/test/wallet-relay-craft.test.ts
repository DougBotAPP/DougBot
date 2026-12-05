import { afterEach, describe, expect, test } from "bun:test";
import { WalletRelayError } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { setWalletRelayBlocked } from "@dougbot/engine";
import { WALLET_RELAY_CRAFT_LIMIT, WALLET_RELAY_CRAFT_TTL_MS } from "../src/routes/wallet-relay/craft";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

// The house craft's unlock at DougBot's wallet relay (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): a
// registered installation that isn't cut off gets the key that opens the sealed texts its image carries, never stored
// on the way.

let pair: WalletRelayPair | null = null;
afterEach(async () => {
  await pair?.close();
  pair = null;
});

const KEY = "c".repeat(64);

describe("POST craft/unlock", () => {
  test("needs the installation's credentials", async () => {
    pair = await createWalletRelayPair({ env: { DOUG_CRAFT_RELAY_KEY: KEY } });
    const res = await pair.relay.app.request("/craft/unlock", { method: "POST" });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(KEY);
    const [row] = await pair.relay.db.select().from(schema.walletRelayInstallations);
    const wrong = await pair.relay.app.request("/craft/unlock", {
      method: "POST",
      headers: { authorization: `Bearer ${row?.id}.nope` },
    });
    expect(wrong.status).toBe(401);
  });

  test("a relay without the key says so", async () => {
    pair = await createWalletRelayPair();
    const res = await pair.installation.client.request("craft/unlock", { method: "POST" });
    expect(res.status).toBe(404);
    expect((await WalletRelayError.from(res)).code).toBe("craft_unavailable");
  });

  test("a registered installation gets the key, kept nowhere on the way", async () => {
    pair = await createWalletRelayPair({ env: { DOUG_CRAFT_RELAY_KEY: KEY } });
    const res = await pair.installation.client.request("craft/unlock", { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ key: KEY, ttlMs: WALLET_RELAY_CRAFT_TTL_MS });
  });

  test("a blocked installation is refused", async () => {
    pair = await createWalletRelayPair({ env: { DOUG_CRAFT_RELAY_KEY: KEY } });
    const [row] = await pair.relay.db.select().from(schema.walletRelayInstallations);
    await setWalletRelayBlocked(pair.relay.db, row?.id ?? "", true);
    const res = await pair.installation.client.request("craft/unlock", { method: "POST" });
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain(KEY);
    expect((await WalletRelayError.from(new Response(body, { status: 403 }))).code).toBe("blocked");
  });

  test("an installation asking in a loop is held", async () => {
    pair = await createWalletRelayPair({ env: { DOUG_CRAFT_RELAY_KEY: KEY } });
    let last = 0;
    for (let i = 0; i <= WALLET_RELAY_CRAFT_LIMIT.limit; i++)
      last = (await pair.installation.client.request("craft/unlock", { method: "POST" })).status;
    expect(last).toBe(429);
  });
});
