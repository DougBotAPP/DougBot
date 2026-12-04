import type { RateLimiter, ZimMedia, ZimMediaTransport } from "@dougbot/adapters";
import type { Config } from "@dougbot/config";
import type { Database } from "@dougbot/db";
import {
  type DougWallet,
  isUuid,
  relayWalletKey,
  type WalletCharges,
  type WalletRelayInstallation,
} from "@dougbot/engine";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";

/**
 * What a service router of DougBot's wallet relay needs (docs/adr/doug-0135-doug-wallet.md §5), so each one is small:
 * who is calling and for which workspace's wallet, whether that wallet can pay, and the relay's refusals. Every router
 * gets the same `WalletRelayDeps`. Nothing of a request or an answer is logged or stored: only what a call cost, by
 * `charges.charge`.
 */
export interface WalletRelayDeps {
  db: Database;
  config: Config;
  /** The relay's charges (it reaches the wallet service itself). */
  charges: WalletCharges;
  /** The wallet service, signed straight (`direct`). */
  media: ZimMedia;
  /** This server's wallet: which services it serves (its house keys) and the meter's pricing. */
  wallet: DougWallet;
  rateLimiter: RateLimiter;
  log?: Logger;
  /** Outbound calls to providers (tests inject a fake). */
  fetch?: typeof fetch;
  /** The wallet service's routes for the passthrough; absent: signed with `ZIM_MEDIA_URL` and `ZIM_MEDIA_SECRET`. */
  transport?: ZimMediaTransport;
  trustedProxies?: readonly string[];
}

export type WalletRelayEnv = {
  Variables: {
    deps: WalletRelayDeps;
    installation: WalletRelayInstallation;
    /** The workspace that pays (`x-dougbot-org`), set by `requireOrg`. */
    orgId: string;
    /** Its wallet's key at the wallet service: `relayWalletKey(installation, workspace)`. */
    wallet: string;
  };
};

/** A router of the relay: its routes declare `requireOrg` on their own paths (`app.use("/jev/*", requireOrg)`). */
export const walletRelayRouter = () => new Hono<WalletRelayEnv>();

/** A refusal in the API's shape, which `WalletRelayError.from` reads back on the installation. */
export function relayError(
  c: Context,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  params?: Record<string, unknown>,
) {
  return apiError(c, status, code, message, params);
}

/** The workspace that pays, from `x-dougbot-org`: 400 `invalid_org` without a uuid there. */
export const requireOrg: MiddlewareHandler<WalletRelayEnv> = async (c, next) => {
  const orgId = c.req.header("x-dougbot-org") ?? "";
  if (!isUuid(orgId)) return relayError(c, 400, "invalid_org", "x-dougbot-org must be the workspace's uuid");
  c.set("orgId", orgId);
  c.set("wallet", relayWalletKey(c.get("installation").id, orgId));
  await next();
};

/**
 * Null when the workspace's wallet can pay `credits` (default one) beyond what its unsent calls take; else the 402
 * `no_credit` answer, with its balance, to return as it is.
 */
export async function payable(c: Context<WalletRelayEnv>, credits = 1): Promise<Response | null> {
  const { charges, wallet } = c.get("deps");
  const key = c.get("wallet");
  if (await charges.canPay(key, credits)) return null;
  const balance = (await wallet.balance(key)) ?? 0;
  return relayError(c, 402, "no_credit", "The workspace's Doug Wallet has no credits for this", { balance });
}
