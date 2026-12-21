import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import {
  BUNDLED_DOUG_TEAM_TEXTS_ENC,
  dougTeamTextsSource,
  isSealedBundle,
  noteCraftUnlock,
  openHouseBundle,
  SEALED_VERSION_V2,
  SealedBundleError,
  sealHouseBundle,
  wrapCraftKeyForClient,
} from "@dougbot/engine";
import type { Context } from "hono";
import { requestLimitIp } from "../../http/client-ip";
import { relayError, requireOrg, type WalletRelayDeps, type WalletRelayEnv, walletRelayRouter } from "./kit";

/**
 * How often one installation may ask for the key: a boot asks once, a person's "try again" a few times; a crash loop
 * or a script is held for the rest of the hour.
 */
export const WALLET_RELAY_CRAFT_LIMIT = { limit: 12, windowMs: 3600_000 };
/**
 * Every installation together, per hour: far above what honest boots ask (a deploy wave of every installation at once
 * included), so a flood of fresh registrations can't turn the unlock into a key dispenser.
 */
export const WALLET_RELAY_CRAFT_TOTAL = { limit: 2000, windowMs: 3600_000 };

/**
 * How often one installation may fetch the sealed bundle: a server built from the repository asks once per boot until
 * its texts open; a loop is held for the rest of the hour.
 */
export const WALLET_RELAY_CRAFT_BUNDLE_LIMIT = { limit: 12, windowMs: 3600_000 };
/** Every installation together, per hour, as the unlock's own ceiling. */
export const WALLET_RELAY_CRAFT_BUNDLE_TOTAL = { limit: 2000, windowMs: 3600_000 };

/** How long an installation may keep the key in memory before it asks again (it never writes it down). */
export const WALLET_RELAY_CRAFT_TTL_MS = 86_400_000;

/**
 * The house craft's unlock (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md,
 * docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 *
 * - `POST /craft/session` (preferred, zero master-key exposure): the installation sends a RAM-only ephemeral X25519
 *   public key (`clientPublicKey`). The relay opens its master sealed bundle strictly inside its own memory using
 *   `DOUG_CRAFT_RELAY_KEY`, generates a fresh 256-bit random session key, re-seals the bundle as `DOUGCRAFT2` bound
 *   to `installation:<id>`, wraps the session key to `clientPublicKey` via X25519 ECDH + HKDF-SHA-256 + AES-256-GCM,
 *   and zeroes the session key. `DOUG_CRAFT_RELAY_KEY` never leaves the relay server.
 * - `GET /craft/bundle` and `POST /craft/unlock`: legacy endpoints kept for older installations already in the field.
 */
export function walletRelayCraftRoutes(deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  app.use("/craft/*", requireOrg);
  const sealed = sealedBundleReader(deps.config.DOUG_TEAM_TEXTS, deps.bundledTexts);

  /**
   * Ephemeral per-installation sealed session (doug-0220): never sends `DOUG_CRAFT_RELAY_KEY` to any client. Each
   * installation receives a unique `DOUGCRAFT2` ciphertext bound to `installation:<id>` plus an X25519-wrapped
   * one-time session key.
   */
  app.post("/craft/session", async (c) => {
    const installation = c.get("installation").id;
    const masterKey = deps.config.DOUG_CRAFT_RELAY_KEY;
    const rawMaster = masterKey ? await sealed() : null;
    if (!masterKey || !rawMaster)
      return relayError(c, 404, "craft_unavailable", "This relay doesn't serve the house craft");
    const body = (await c.req.json().catch(() => null)) as { clientPublicKey?: unknown } | null;
    const clientPublicKey = typeof body?.clientPublicKey === "string" ? body.clientPublicKey.trim() : "";
    if (!clientPublicKey)
      return relayError(c, 400, "invalid_request", "Missing ephemeral clientPublicKey for craft session");
    const taken = await deps.rateLimiter.consume(`wallet-relay:craft:${installation}`, WALLET_RELAY_CRAFT_LIMIT);
    if (!taken.allowed) return limited(c, taken.resetAt);
    const total = await deps.rateLimiter.consume("wallet-relay:craft", WALLET_RELAY_CRAFT_TOTAL);
    if (!total.allowed) {
      deps.log?.warn("wallet relay: the house craft's hourly ceiling was reached", { installationId: installation });
      return limited(c, total.resetAt);
    }
    const binding = `installation:${installation}`;
    const sessionKey = randomBytes(32);
    try {
      const texts = openHouseBundle(rawMaster, masterKey);
      const wrapped = wrapCraftKeyForClient(sessionKey, clientPublicKey, binding);
      const sealedForClient = sealHouseBundle(texts, sessionKey, { version: SEALED_VERSION_V2, binding });
      await noteCraftUnlock(deps.db, installation);
      deps.log?.info("wallet relay: ephemeral house craft session issued", {
        installationId: installation,
        bytes: sealedForClient.byteLength,
        ip: requestLimitIp(c.req.raw.headers, deps.trustedProxies),
      });
      c.header("cache-control", "no-store");
      return c.json(
        {
          version: SEALED_VERSION_V2,
          bundle: sealedForClient.toString("base64"),
          wrappedKey: wrapped.wrappedKey,
          serverPublicKey: wrapped.serverPublicKey,
          binding,
          ttlMs: WALLET_RELAY_CRAFT_TTL_MS,
          expiresAt: Date.now() + WALLET_RELAY_CRAFT_TTL_MS,
        },
        200,
      );
    } catch (error) {
      if (error instanceof SealedBundleError && /public key/i.test(error.message)) {
        return relayError(c, 400, "invalid_request", "Invalid ephemeral clientPublicKey");
      }
      deps.log?.error("wallet relay: could not issue ephemeral house craft session", {
        installationId: installation,
        error: String(error),
      });
      return relayError(c, 500, "internal_error", "Could not prepare house craft session");
    } finally {
      sessionKey.fill(0);
    }
  });

  /**
   * The sealed bundle itself (doug-0136 addendum 2026-12-06): a server built from the repository carries no texts, so
   * it fetches here the same sealed file this relay's image carries, then asks `craft/unlock` for the key like any
   * image. Only the sealed bytes ever leave: a relay that reads its own texts from plain JSON, a folder or an address
   * sends its image's sealed file, and one with no sealed file, or with no key to hand out (so nobody could open it),
   * answers `craft_unavailable`.
   */
  app.get("/craft/bundle", async (c) => {
    if (deps.config.DOUG_CRAFT_ALLOW_LEGACY_UNLOCK !== "on") {
      return relayError(
        c,
        410,
        "legacy_unlock_disabled",
        "Legacy master-key bundle download is disabled; use POST /craft/session with an ephemeral X25519 key",
      );
    }
    const installation = c.get("installation").id;
    const bytes = deps.config.DOUG_CRAFT_RELAY_KEY ? await sealed() : null;
    if (!bytes) return relayError(c, 404, "craft_unavailable", "This relay doesn't serve the house craft");
    const taken = await deps.rateLimiter.consume(
      `wallet-relay:craft-bundle:${installation}`,
      WALLET_RELAY_CRAFT_BUNDLE_LIMIT,
    );
    if (!taken.allowed) return limited(c, taken.resetAt);
    const total = await deps.rateLimiter.consume("wallet-relay:craft-bundle", WALLET_RELAY_CRAFT_BUNDLE_TOTAL);
    if (!total.allowed) {
      deps.log?.warn("wallet relay: the house craft bundle's hourly ceiling was reached", {
        installationId: installation,
      });
      return limited(c, total.resetAt);
    }
    deps.log?.info("wallet relay: house craft bundle sent", {
      installationId: installation,
      bytes: bytes.byteLength,
      ip: requestLimitIp(c.req.raw.headers, deps.trustedProxies),
    });
    c.header("cache-control", "no-store");
    return c.body(new Uint8Array(bytes), 200, { "content-type": "application/octet-stream" });
  });

  app.post("/craft/unlock", async (c) => {
    if (deps.config.DOUG_CRAFT_ALLOW_LEGACY_UNLOCK !== "on") {
      return relayError(
        c,
        410,
        "legacy_unlock_disabled",
        "Legacy master-key unlock is disabled; use POST /craft/session with an ephemeral X25519 key",
      );
    }
    const installation = c.get("installation").id;
    const key = deps.config.DOUG_CRAFT_RELAY_KEY;
    if (!key) return relayError(c, 404, "craft_unavailable", "This relay doesn't unlock the house craft");
    const taken = await deps.rateLimiter.consume(`wallet-relay:craft:${installation}`, WALLET_RELAY_CRAFT_LIMIT);
    if (!taken.allowed) return limited(c, taken.resetAt);
    const total = await deps.rateLimiter.consume("wallet-relay:craft", WALLET_RELAY_CRAFT_TOTAL);
    if (!total.allowed) {
      deps.log?.warn("wallet relay: the house craft's hourly ceiling was reached", { installationId: installation });
      return limited(c, total.resetAt);
    }
    await noteCraftUnlock(deps.db, installation);
    deps.log?.info("wallet relay: house craft unlocked", {
      installationId: installation,
      ip: requestLimitIp(c.req.raw.headers, deps.trustedProxies),
    });
    c.header("cache-control", "no-store");
    return c.json({ key, ttlMs: WALLET_RELAY_CRAFT_TTL_MS }, 200);
  });

  return app;
}

/**
 * The sealed file this relay hands out: its own `DOUG_TEAM_TEXTS` when that is sealed, else the one its image carries.
 * dougbot.app reads its own texts from a plain file, so without the second every server asking was refused. Read again
 * only when it changed on disk; null when there is none, or when `DOUG_TEAM_TEXTS` is `off`.
 */
function sealedBundleReader(configured: string | undefined, bundled = BUNDLED_DOUG_TEAM_TEXTS_ENC) {
  const own = dougTeamTextsSource(configured);
  const readers = own ? [...new Set([own, bundled])].map(sealedFileReader) : [];
  return async (): Promise<Uint8Array | null> => {
    for (const read of readers) {
      const bytes = await read();
      if (bytes) return bytes;
    }
    return null;
  };
}

function sealedFileReader(path: string) {
  let cached: { mtimeMs: number; size: number; bytes: Uint8Array | null } | null = null;
  return async (): Promise<Uint8Array | null> => {
    if (/^https:\/\//i.test(path)) return null;
    try {
      const info = await stat(path);
      if (!info.isFile()) return null;
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.bytes;
      const read = new Uint8Array(await readFile(path));
      cached = { mtimeMs: info.mtimeMs, size: info.size, bytes: isSealedBundle(read) ? read : null };
      return cached.bytes;
    } catch {
      return null;
    }
  };
}

function limited(c: Context<WalletRelayEnv>, resetAt: Date) {
  c.header("retry-after", String(Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))));
  return relayError(c, 429, "rate_limited", "Too many requests. Try again later", { retryable: true });
}
