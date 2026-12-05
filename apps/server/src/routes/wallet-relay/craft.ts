import { noteCraftUnlock } from "@dougbot/engine";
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

function limited(c: Context<WalletRelayEnv>, resetAt: Date) {
  c.header("retry-after", String(Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))));
  return relayError(c, 429, "rate_limited", "Too many requests. Try again later", { retryable: true });
}
