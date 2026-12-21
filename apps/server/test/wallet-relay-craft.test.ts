import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WalletRelayError } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import {
  dougTeamTexts,
  generateCraftKeyPair,
  openHouseBundle,
  sealHouseBundle,
  setWalletRelayBlocked,
  unwrapCraftKeyFromRelay,
  walletRelayInstallationFacts,
} from "@dougbot/engine";
import {
  WALLET_RELAY_CRAFT_LIMIT,
  WALLET_RELAY_CRAFT_TOTAL,
  WALLET_RELAY_CRAFT_TTL_MS,
} from "../src/routes/wallet-relay/craft";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

// The house craft's unlock at DougBot's wallet relay (docs/adr/doug-0136, doug-0220):
// - Legacy `POST /craft/unlock` and `GET /craft/bundle` are disabled by default (410 legacy_unlock_disabled) so the
//   master key `DOUG_CRAFT_RELAY_KEY` never leaves the relay.
// - `POST /craft/session` issues a per-installation DOUGCRAFT2 bundle with an ephemeral X25519-wrapped session key.

let pair: WalletRelayPair | null = null;
let dir: string | null = null;
afterEach(async () => {
  await pair?.close();
  pair = null;
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = null;
  }
});

const KEY = "c".repeat(64);
const ORG = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";

async function sealedRelay(extraEnv: Record<string, string> = {}) {
  dir = await mkdtemp(join(tmpdir(), "craft-relay-"));
  const file = join(dir, "texts.enc");
  const texts = dougTeamTexts();
  if (!texts) throw new Error("test doug team texts not loaded");
  await writeFile(file, sealHouseBundle(texts, KEY));
  return {
    texts,
    pair: await createWalletRelayPair({ env: { DOUG_TEAM_TEXTS: file, DOUG_CRAFT_RELAY_KEY: KEY, ...extraEnv } }),
  };
}

describe("POST craft/session (default, zero master-key exposure)", () => {
  test("legacy craft/unlock and craft/bundle are disabled by default and never expose DOUG_CRAFT_RELAY_KEY", async () => {
    ({ pair } = await sealedRelay());
    const unlockRes = await pair.installation.client.request("craft/unlock", { method: "POST", org: ORG });
    expect(unlockRes.status).toBe(410);
    const unlockText = await unlockRes.text();
    expect(unlockText).not.toContain(KEY);
    expect((await WalletRelayError.from(new Response(unlockText, { status: 410 }))).code).toBe(
      "legacy_unlock_disabled",
    );

    const bundleRes = await pair.installation.client.request("craft/bundle", { org: ORG });
    expect(bundleRes.status).toBe(410);
    expect((await WalletRelayError.from(bundleRes)).code).toBe("legacy_unlock_disabled");
  });

  test("needs the installation's credentials", async () => {
    ({ pair } = await sealedRelay());
    const clientPair = generateCraftKeyPair();
    const res = await pair.relay.app.request("/craft/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
    });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(KEY);
    const [row] = await pair.relay.db.select().from(schema.walletRelayInstallations);
    const wrong = await pair.relay.app.request("/craft/session", {
      method: "POST",
      headers: { authorization: `Bearer ${row?.id}.nope`, "content-type": "application/json" },
      body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
    });
    expect(wrong.status).toBe(401);
  });

  test("a relay without the key says craft_unavailable", async () => {
    pair = await createWalletRelayPair();
    const clientPair = generateCraftKeyPair();
    const res = await pair.installation.client.request("craft/session", {
      method: "POST",
      org: ORG,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
    });
    expect(res.status).toBe(404);
    expect((await WalletRelayError.from(res)).code).toBe("craft_unavailable");
  });

  test("a registered installation receives an installation-bound X25519 session without seeing the master key", async () => {
    const built = await sealedRelay();
    pair = built.pair;
    const clientPair = generateCraftKeyPair();
    const res = await pair.installation.client.request("craft/session", {
      method: "POST",
      org: ORG,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const raw = await res.text();
    expect(raw).not.toContain(KEY);
    const body = JSON.parse(raw) as {
      version: number;
      bundle: string;
      wrappedKey: string;
      serverPublicKey: string;
      binding: string;
      ttlMs: number;
      expiresAt: number;
    };
    expect(body.version).toBe(2);
    expect(body.ttlMs).toBe(WALLET_RELAY_CRAFT_TTL_MS);
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    const [row] = await pair.relay.db.select().from(schema.walletRelayInstallations);
    expect(body.binding).toBe(`installation:${row?.id}`);
    const sessionKey = unwrapCraftKeyFromRelay(
      { serverPublicKey: body.serverPublicKey, wrappedKey: body.wrappedKey },
      clientPair,
      body.binding,
    );
    expect(
      openHouseBundle(new Uint8Array(Buffer.from(body.bundle, "base64")), sessionKey, { binding: body.binding }),
    ).toEqual(built.texts);
  });

  test("a blocked installation is refused", async () => {
    ({ pair } = await sealedRelay());
    const [row] = await pair.relay.db.select().from(schema.walletRelayInstallations);
    await setWalletRelayBlocked(pair.relay.db, row?.id ?? "", true);
    const clientPair = generateCraftKeyPair();
    const res = await pair.installation.client.request("craft/session", {
      method: "POST",
      org: ORG,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
    });
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain(KEY);
    expect((await WalletRelayError.from(new Response(body, { status: 403 }))).code).toBe("blocked");
  });

  test("an installation asking in a loop is held", async () => {
    ({ pair } = await sealedRelay());
    const clientPair = generateCraftKeyPair();
    let last = 0;
    for (let i = 0; i <= WALLET_RELAY_CRAFT_LIMIT.limit; i++) {
      last = (
        await pair.installation.client.request("craft/session", {
          method: "POST",
          org: ORG,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
        })
      ).status;
    }
    expect(last).toBe(429);
  });

  test("R4: an anonymous registration with no workspace gets nothing", async () => {
    ({ pair } = await sealedRelay());
    const reg = await pair.relay.app.request("/instances", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(reg.status).toBe(201);
    const { id, secret } = (await reg.json()) as { id: string; secret: string };
    const clientPair = generateCraftKeyPair();
    const res = await pair.relay.app.request("/craft/session", {
      method: "POST",
      headers: { authorization: `Bearer ${id}.${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(KEY);
    const facts = await walletRelayInstallationFacts(pair.relay.db, id);
    expect(facts?.usedAt).toBeNull();
    expect(facts?.craftUnlocks).toBe(0);
  });

  test("each session unlock is counted on the installation for the operator", async () => {
    ({ pair } = await sealedRelay());
    const clientPair = generateCraftKeyPair();
    for (let i = 0; i < 2; i++) {
      expect(
        (
          await pair.installation.client.request("craft/session", {
            method: "POST",
            org: ORG,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
          })
        ).status,
      ).toBe(200);
    }
    const [row] = await pair.relay.db.select().from(schema.walletRelayInstallations);
    const facts = await walletRelayInstallationFacts(pair.relay.db, row?.id ?? "");
    expect(facts?.craftUnlocks).toBe(2);
    expect(facts?.craftUnlockedAt).toBeInstanceOf(Date);
    expect(facts?.usedAt).toBeInstanceOf(Date);
  });

  test("past the hourly ceiling for every installation together, nobody gets a session", async () => {
    ({ pair } = await sealedRelay());
    for (let i = 0; i < WALLET_RELAY_CRAFT_TOTAL.limit; i++)
      await pair.relay.rateLimiter.consume("wallet-relay:craft", WALLET_RELAY_CRAFT_TOTAL);
    const clientPair = generateCraftKeyPair();
    const res = await pair.installation.client.request("craft/session", {
      method: "POST",
      org: ORG,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientPublicKey: clientPair.publicKey }),
    });
    expect(res.status).toBe(429);
    expect(await res.text()).not.toContain(KEY);
  });
});

describe("legacy POST craft/unlock (explicit DOUG_CRAFT_ALLOW_LEGACY_UNLOCK=on opt-in only)", () => {
  test("a registered installation gets the key only when legacy opt-in is explicitly enabled", async () => {
    pair = await createWalletRelayPair({
      env: { DOUG_CRAFT_RELAY_KEY: KEY, DOUG_CRAFT_ALLOW_LEGACY_UNLOCK: "on" },
    });
    const res = await pair.installation.client.request("craft/unlock", { method: "POST", org: ORG });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ key: KEY, ttlMs: WALLET_RELAY_CRAFT_TTL_MS });
  });
});
