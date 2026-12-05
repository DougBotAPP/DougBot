import type { Context } from "hono";
import { relayError, type WalletRelayDeps, type WalletRelayEnv, walletRelayRouter } from "./kit";

/** How often one installation may ask for the key: a boot asks once, a crash loop is held. */
export const WALLET_RELAY_CRAFT_LIMIT = { limit: 30, windowMs: 60_000 };

/** How long an installation may keep the key in memory before it asks again (it never writes it down). */
export const WALLET_RELAY_CRAFT_TTL_MS = 86_400_000;

/**
 * The house craft's unlock (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): the published image carries
 * the Doug team's texts sealed, and a registered installation that isn't cut off asks here, at boot, for the key that
 * opens them in its memory. Behind the relay's own authentication and blocklist (`walletRelayRoutes`), like every
 * service of it. The key is `DOUG_CRAFT_RELAY_KEY`; without it, `craft_unavailable`. Never logged, never cached.
 */
export function walletRelayCraftRoutes(deps: WalletRelayDeps) {
  const app = walletRelayRouter();

  app.post("/craft/unlock", async (c) => {
    const taken = await deps.rateLimiter.consume(
      `wallet-relay:craft:${c.get("installation").id}`,
      WALLET_RELAY_CRAFT_LIMIT,
    );
    if (!taken.allowed) return limited(c, taken.resetAt);
    const key = deps.config.DOUG_CRAFT_RELAY_KEY;
    if (!key) return relayError(c, 404, "craft_unavailable", "This relay doesn't unlock the house craft");
    c.header("cache-control", "no-store");
    return c.json({ key, ttlMs: WALLET_RELAY_CRAFT_TTL_MS }, 200);
  });

  return app;
}

function limited(c: Context<WalletRelayEnv>, resetAt: Date) {
  c.header("retry-after", String(Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))));
  return relayError(c, 429, "rate_limited", "Too many requests. Try again later", { retryable: true });
}
