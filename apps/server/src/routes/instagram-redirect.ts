import { recordTrackedLinkClick } from "@dougbot/engine";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { requestLimitIp } from "../http/client-ip";
import type { AppDeps } from "./app/context";

/** Per-IP cap on tracked redirect lookups: prevents click-table flooding while staying invisible to real traffic. */
export const INSTAGRAM_REDIRECT_PER_IP = { limit: 120, windowMs: 60_000 };
const SLUG_RE = /^[a-z0-9_-]{4,32}$/i;

/**
 * Public short-link redirect for native Instagram DM automation (`GET /r/:slug`,
 * `docs/adr/doug-0146-native-instagram-and-dm-automation.md`). Records HMAC click telemetry and redirects `302`
 * before SPA routing.
 */
export function registerInstagramRedirect(app: OpenAPIHono, deps: AppDeps) {
  app.get("/r/:slug", async (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    c.header("x-robots-tag", "noindex");

    const slug = c.req.param("slug");
    if (!SLUG_RE.test(slug)) {
      return c.text("Not found", 404);
    }

    const ip = requestLimitIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES);
    if (!(await deps.adapters.rateLimiter.consume(`instagram-redirect:${ip}`, INSTAGRAM_REDIRECT_PER_IP)).allowed) {
      c.header("retry-after", "60");
      return c.text("Too many requests", 429);
    }

    const hit = await recordTrackedLinkClick(deps.db, {
      slug,
      recipientHash: c.req.query("r") ?? null,
      ip,
      userAgent: c.req.header("user-agent") ?? null,
      referrer: c.req.header("referer") ?? null,
      secret: deps.config.AGENTES_SECRET,
    });
    if (!hit) {
      return c.text("Not found", 404);
    }

    return c.redirect(hit.destinationUrl, 302);
  });
}
