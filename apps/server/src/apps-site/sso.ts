import { isValidSlug, mintAppSsoCode, ValidationError } from "@dougbot/engine";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { compressJson } from "../http/compress";
import { pageLocale } from "../http/error-page";
import { apiError, domainErrorResponse } from "../http/errors";
import { createValueCache } from "../http/w19-route-cache";
import type { Logger } from "../logger";
import { type AppDeps, createAppRouter, requireSession, signInFirst } from "../routes/app/context";
import { appAddress } from "./address";
import { createAppsSite, serveAppLibrary } from "./index";
import { APP_LIB_PATH } from "./libs";
import { SHELL_CSP, sitePage } from "./shell";
import { siteWords } from "./words";

/**
 * A member's way into a published app, on the workspace's side (docs/adr/doug-0191-published-apps.md): the app's page
 * sends the browser here with a name, a challenge and a state, and it goes back to that app with a code good once and
 * for a minute. Where it goes back is made from the app's stored name: nothing in the address can send a code elsewhere.
 */
async function handOver(deps: AppDeps, c: Context, userId: string): Promise<string> {
  const state = c.req.query("state") ?? "";
  const slug = c.req.query("slug") ?? "";
  const callback = c.req.query("returnUrl");
  if (callback !== undefined) {
    if (!isValidSlug(slug)) throw new ValidationError("Invalid app address.", "app.sso_invalid");
    const expected = appAddress(deps.config, slug);
    if (callback !== `${expected.origin}${expected.base}/_doug/auth/callback`)
      throw new ValidationError("Invalid app address.", "app.sso_invalid");
  }
  const { code, app } = await mintAppSsoCode(deps, {
    userId,
    slug,
    challenge: c.req.query("challenge") ?? c.req.query("code_challenge") ?? "",
    state,
  });
  const at = appAddress(deps.config, app.slug);
  return `${at.origin}${at.base}/_doug/auth/callback?${new URLSearchParams({ code, state })}`;
}

const allowed = async (deps: AppDeps, userId: string) =>
  (await deps.adapters.rateLimiter.consume(`app-sso:${userId}`, { limit: 30, windowMs: 60_000 })).allowed;
const PRIVATE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

/** `GET /api/app/local-apps/sso`: the same for our own pages, as an address to go to when they ask for JSON. */
export function localAppsSsoRoutes(deps: AppDeps) {
  const api = createAppRouter(deps);
  api.use("/local-apps/sso", requireSession(deps.auth));
  api.get("/local-apps/sso", async (c) => {
    if (!deps.config.APPS_HOSTING) return apiError(c, 404, "not_found", "Not found");
    const user = c.get("user");
    if (!(await allowed(deps, user.id))) return apiError(c, 429, "app.too_many", "Too many tries. Wait a little.");
    const redirect = await handOver(deps, c, user.id);
    for (const [name, value] of Object.entries(PRIVATE)) c.header(name, value);
    return (c.req.header("accept") ?? "").includes("application/json")
      ? c.json({ redirect })
      : c.redirect(redirect, 302);
  });
  return api;
}

/** What a server that hosts apps answers at its own address. */
export function registerAppsSite(app: OpenAPIHono, deps: AppDeps, webDir: string | undefined, log: Logger | undefined) {
  const { config } = deps;
  const site = createAppsSite({ db: deps.db, config, adapters: deps.adapters, webDir, log });
  const tlsAskCache = createValueCache<boolean>({ ttlMs: 5_000, maxEntries: 2_000 });

  app.use("/a/:slug/_doug/db/*", compressJson);
  app.all("/a/:slug", (c) => site.fetch(c.req.raw));
  app.all("/a/:slug/*", (c) => site.fetch(c.req.raw));
  app.get(`${APP_LIB_PATH}/*`, (c) => serveAppLibrary(c, c.req.path) ?? c.text("Not found", 404));

  // What the proxy asks before it has a certificate made (Caddy's `on_demand_tls`): yes only for an app that is open.
  app.get("/_doug/tls-ask", async (c) => {
    c.header("cache-control", "no-store");
    const domain = (c.req.query("domain") ?? "").trim().toLowerCase().replace(/\.$/, "");
    const ok = await tlsAskCache.getOrLoad(domain, () => site.mayCertify(domain || undefined), {
      ttlMs: (certifiable) => (certifiable ? 5_000 : 30_000),
    });
    return ok ? c.text("ok") : c.text("Not found", 404);
  });

  app.use("/apps/authorize", async (c, next) =>
    config.APPS_HOSTING ? next() : c.text("Not found", 404, { "cache-control": "no-store" }),
  );
  app.use("/apps/authorize", signInFirst(deps.auth, config.PUBLIC_URL) as never);
  app.get("/apps/authorize", async (c) => {
    const user = (c.var as unknown as { user: { id: string } }).user;
    for (const [name, value] of Object.entries(PRIVATE)) c.header(name, value);
    c.header("x-frame-options", "DENY");
    const locale = pageLocale(c);
    const words = siteWords(locale);
    const page = (status: 400 | 403 | 429, said: { title: string; text: string }) =>
      c.html(sitePage(locale, said, { href: `${config.PUBLIC_URL.replace(/\/+$/, "")}/`, label: words.back }), status, {
        "content-security-policy": SHELL_CSP,
      });
    if (!(await allowed(deps, user.id)))
      return page(429, { title: words.broken.title, text: words.shell.errors["app.too_many"] ?? "" });
    try {
      return c.redirect(await handOver(deps, c, user.id), 302);
    } catch (error) {
      const refused = domainErrorResponse(error, c);
      if (!refused) throw error;
      return refused.status === 403 ? page(403, words.denied) : page(400, words.broken);
    }
  });
}
