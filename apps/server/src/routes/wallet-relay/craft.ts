import { readFile, stat } from "node:fs/promises";
import { BUNDLED_DOUG_TEAM_TEXTS_ENC, dougTeamTextsSource, isSealedBundle, noteCraftUnlock } from "@dougbot/engine";
import type { Context } from "hono";
import { requestLimitIp } from "../../http/client-ip";
import { matchesIfNoneMatch } from "../../http/etag";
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
 * The house craft's unlock (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): the published image carries
 * the Doug team's texts sealed, and a registered installation that isn't cut off asks here, at boot, for the key that
 * opens them in its memory. Asked for one of its workspaces (`requireOrg`, as every paid route: a bare registration with
 * no workspace gets nothing, docs/adr/doug-0135-doug-wallet.md addendum 2026-12-05), held per installation and for
 * every installation together, and each unlock recorded on the installation's row (`noteCraftUnlock`: how many and
 * when, which the operator reads with its facts) and in the log with the asking address. The key is
 * `DOUG_CRAFT_RELAY_KEY`; without it, `craft_unavailable`. The key itself is never logged, never cached.
 */
export function walletRelayCraftRoutes(deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  app.use("/craft/*", requireOrg);
  const sealed = sealedBundleReader(deps.config.DOUG_TEAM_TEXTS, deps.bundledTexts);

  /**
   * The sealed bundle itself (doug-0136 addendum 2026-12-06): a server built from the repository carries no texts, so
   * it fetches here the same sealed file this relay's image carries, then asks `craft/unlock` for the key like any
   * image. Only the sealed bytes ever leave: a relay that reads its own texts from plain JSON, a folder or an address
   * sends its image's sealed file, and one with no sealed file, or with no key to hand out (so nobody could open it),
   * answers `craft_unavailable`.
   */
  app.get("/craft/bundle", async (c) => {
    const installation = c.get("installation").id;
    if (!deps.config.DOUG_CRAFT_RELAY_KEY)
      return relayError(c, 404, "craft_unavailable", "This relay doesn't serve the house craft");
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
    const bundle = await sealed();
    if (!bundle) return relayError(c, 404, "craft_unavailable", "This relay doesn't serve the house craft");
    c.header("cache-control", "no-store");
    c.header("etag", bundle.etag);
    if (matchesIfNoneMatch(c.req.header("if-none-match"), bundle.etag)) {
      return c.body(null, 304);
    }
    deps.log?.info("wallet relay: house craft bundle sent", {
      installationId: installation,
      bytes: bundle.bytes.byteLength,
      ip: requestLimitIp(c.req.raw.headers, deps.trustedProxies),
    });
    return c.body(bundle.bytes, 200, { "content-type": "application/octet-stream" });
  });

  app.post("/craft/unlock", async (c) => {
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
interface SealedBundle {
  bytes: Uint8Array<ArrayBuffer>;
  etag: string;
}

/** How long a `stat` check is trusted before re-statting the bundle on disk. */
const STAT_CACHE_TTL_MS = 5_000;

function sealedBundleReader(configured: string | undefined, bundled = BUNDLED_DOUG_TEAM_TEXTS_ENC) {
  const own = dougTeamTextsSource(configured);
  const readers = own ? [...new Set([own, bundled])].map(sealedFileReader) : [];
  return async (): Promise<SealedBundle | null> => {
    for (const read of readers) {
      const bundle = await read();
      if (bundle) return bundle;
    }
    return null;
  };
}

function sealedFileReader(path: string) {
  let cached: { checkedAt: number; mtimeMs: number; size: number; bundle: SealedBundle | null } | null = null;
  return async (): Promise<SealedBundle | null> => {
    if (/^https:\/\//i.test(path)) return null;
    const now = Date.now();
    if (cached && now - cached.checkedAt < STAT_CACHE_TTL_MS) return cached.bundle;
    try {
      const info = await stat(path);
      if (!info.isFile()) return null;
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        cached.checkedAt = now;
        return cached.bundle;
      }
      const buf = await readFile(path);
      const read = new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
      const bundle = isSealedBundle(read)
        ? { bytes: read, etag: `"${new Bun.CryptoHasher("sha256").update(read).digest("hex").slice(0, 16)}"` }
        : null;
      cached = { checkedAt: now, mtimeMs: info.mtimeMs, size: info.size, bundle };
      return bundle;
    } catch {
      cached = null;
      return null;
    }
  };
}

function limited(c: Context<WalletRelayEnv>, resetAt: Date) {
  c.header("retry-after", String(Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))));
  return relayError(c, 429, "rate_limited", "Too many requests. Try again later", { retryable: true });
}
