import type { CaptchaSolver } from "@dougbot/adapters";
import { captchaPersonsHost, solveOnWallet } from "@dougbot/engine";
import { z } from "zod";
import {
  relayError,
  requireOrg,
  type WalletRelayDeps,
  type WalletRelayHints,
  walletRelayRouter,
  walletUnknown,
} from "./kit";

/**
 * A site's check at the wallet relay (docs/adr/doug-0221-captcha-on-chosen-sites.md): `POST captcha/solve`, served only
 * where this server has CapMonster's key. Which sites and pages is the installation's rule; a bank's or a government's
 * is refused here too, since an installation's check is never believed. Only a solved one is charged. Nothing of a
 * request or an answer is logged or kept.
 */
export interface WalletRelayCaptchaDeps {
  solver: CaptchaSolver | null;
}

/** What one installation may ask a minute: what isn't solved costs it nothing and may cost this server. */
export const WALLET_CAPTCHA_LIMIT = { limit: 10, windowMs: 60_000 } as const;

const TASK = z.object({
  kind: z.enum(["turnstile", "recaptcha_v2"]),
  url: z.url().max(2048),
  siteKey: z.string().regex(/^[\w.-]{8,200}$/),
  action: z.string().max(100).optional(),
  data: z.string().max(300).optional(),
  invisible: z.boolean().optional(),
});

export function walletRelayCaptchaHints(deps: WalletRelayDeps): WalletRelayHints {
  const solver = deps.services?.captcha?.solver;
  return solver
    ? { captcha: { costNanoUsd: solver.maxCostNanoUsd("turnstile"), unit: "call", model: solver.name } }
    : {};
}

export function walletRelayCaptchaRoutes(deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  app.use("/captcha/*", requireOrg);
  app.post("/captcha/solve", async (c) => {
    const solver = deps.services?.captcha?.solver;
    if (!solver) return relayError(c, 404, "service_off", "This relay doesn't serve this service");
    const limit = await deps.rateLimiter.consume(
      `wallet-relay:captcha:${c.get("installation").id}`,
      WALLET_CAPTCHA_LIMIT,
    );
    if (!limit.allowed) return relayError(c, 429, "rate_limited", "Too many requests. Try again later");
    const task = TASK.safeParse(await c.req.json().catch(() => null));
    if (!task.success) return relayError(c, 400, "invalid_request", "Not a site check this relay takes");
    const page = new URL(task.data.url);
    if (page.protocol !== "https:" || captchaPersonsHost(page.hostname))
      return relayError(c, 400, "invalid_request", "This page is a person's");
    const answer = await solveOnWallet(deps.charges, c.get("wallet"), solver, task.data);
    if (answer === "unread") return walletUnknown(c);
    if (answer === "short") {
      return relayError(c, 402, "no_credit", "The workspace's Doug Wallet has no credits for this", {
        balance: Math.max(0, Math.floor((await deps.charges.available(c.get("wallet"))) ?? 0)),
      });
    }
    return c.json(answer);
  });
  return app;
}
