import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { requestLimitIp } from "../http/client-ip";
import { apiError, errorResponse } from "../http/errors";
import { humanCheckRefusal } from "../http/human-check";
import { type AppDeps, allowedOrigins, json, objectBody } from "./app/context";

const hourly = (limit: number) => ({ limit, windowMs: 3600_000 });
const totals = { waitlist: hourly(500), "partner-waitlist": hourly(500), "company-request": hourly(200) };
type Action = keyof typeof totals | "waitlist-confirm" | "company-request-confirm" | "company-request-delete";
const join = hourly(10);
const byLink = hourly(30);

/** Only the two waiting lists admit the separate landing origin. Each action has its own hourly quota. */
export function landingChecks({ config, adapters: { rateLimiter, humanCheck } }: AppDeps, landing?: string | null) {
  const origins = allowedOrigins(config);
  if (landing) origins.add(landing);
  return async (c: Context, action: Action) => {
    const origin = c.req.header("origin");
    if (!origin || !origins.has(origin)) return apiError(c, 403, "bad_origin", "Cross-origin request refused");
    const headers = c.req.raw.headers;
    const ip = requestLimitIp(headers, config.TRUSTED_PROXIES);
    const total =
      action === "waitlist" || action === "partner-waitlist" || action === "company-request" ? totals[action] : null;
    const limited = () => apiError(c, 429, "rate_limited", "Too many requests. Try again later.");
    if (!(await rateLimiter.consume(`${action}:${ip}`, total ? join : byLink)).allowed) return limited();
    if (!total) return;
    // Refused bots never spend the total. Opening a link has only a per-address limit.
    const refused = await humanCheckRefusal(humanCheck, headers, "waitlist", config.TRUSTED_PROXIES);
    if (refused) return apiError(c, 403, refused.code, refused.message);
    if (!(await rateLimiter.consume(`${action}:all`, total)).allowed) return limited();
  };
}

export const linkRequest = { body: objectBody({ token: z.string().max(64) }) };
export const formOk = (description: string) => json(z.object({ ok: z.literal(true) }), description);
export const formRefusal = errorResponse(
  "Not from our origin (`bad_origin`), or the bot check refused (`human_check`, `human_check_blocked`)",
);
export const formLimit = errorResponse("Too many attempts (`rate_limited`)");
export const linkErrors = {
  400: errorResponse("Unknown or expired link (`invalid_token`) or bad body (`invalid_request`)"),
  403: errorResponse("Not from our origin (`bad_origin`)"),
};
