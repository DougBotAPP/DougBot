import type { RateLimiter } from "@dougbot/adapters";
import { validTunnelName } from "@dougbot/client/lib/tunnel-name";
import type { Config } from "@dougbot/config";
import { type Database, eq, schema } from "@dougbot/db";
import { isUuid, randomToken, safeEqual, sha256 } from "@dougbot/engine";
import { Hono } from "hono";
import { z } from "zod";
import { requestLimitIp } from "../../http/client-ip";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";
import { TunnelCapacityError, type TunnelProvider } from "./cloudflare";
import { TunnelNameTaken, tunnelService } from "./service";

const installations = schema.tunnelRelayInstallations;
const input = z.strictObject({
  port: z.number().int().min(1024).max(65535),
  alias: z.string().refine(validTunnelName).optional(),
});

export function tunnelRelayRoutes(deps: {
  db: Database;
  config: Config;
  rateLimiter: RateLimiter;
  provider?: TunnelProvider;
  log?: Logger;
}) {
  const { db, config, rateLimiter } = deps;
  const service = tunnelService(db, config, deps.provider);
  const app = new Hono<{ Variables: { installation: string } }>();
  app.use("*", async (context, next) => {
    context.header("cache-control", "no-store");
    if (context.req.header("origin")) return apiError(context, 403, "forbidden", "Only server requests are accepted");
    await next();
  });
  app.post("/instances", async (context) => {
    const ip = requestLimitIp(context.req.raw.headers, config.TRUSTED_PROXIES);
    const limit = await rateLimiter.consume(`tunnel:register:${ip}`, { limit: 5, windowMs: 86400_000 });
    if (!limit.allowed) return apiError(context, 429, "rate_limited", "Too many registrations");
    const daily = await rateLimiter.consume("tunnel:register", { limit: 500, windowMs: 86400_000 });
    if (!daily.allowed) return apiError(context, 429, "capacity", "No more registrations today");
    const id = crypto.randomUUID();
    const secret = randomToken(32);
    await db.insert(installations).values({ id, secretHash: sha256(secret) });
    return context.json({ id, secret }, 201);
  });
  app.use("/tunnel", async (context, next) => {
    const match = /^Bearer ([0-9a-f-]{36})\.([a-zA-Z0-9_-]{43})$/.exec(context.req.header("authorization") ?? "");
    const id = match?.[1];
    const [row] =
      id && isUuid(id)
        ? await db
            .select({
              id: installations.id,
              secretHash: installations.secretHash,
              suspendedAt: installations.suspendedAt,
            })
            .from(installations)
            .where(eq(installations.id, id))
        : [];
    if (!row || !safeEqual(row.secretHash, sha256(match?.[2] ?? "")))
      return apiError(context, 401, "unauthorized", "Unknown installation or wrong secret");
    if (row.suspendedAt && context.req.method !== "DELETE")
      return apiError(context, 403, "suspended", "This address has been suspended");
    const limit = await rateLimiter.consume(`tunnel:${row.id}`, { limit: 6, windowMs: 60_000 });
    if (!limit.allowed) return apiError(context, 429, "rate_limited", "Too many changes");
    context.set("installation", row.id);
    await next();
  });
  app.put("/tunnel", async (context) => {
    const parsed = input.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) return apiError(context, 400, "invalid_request", "Expected a server port");
    const issued = await service.connect(context.get("installation"), parsed.data.port, parsed.data.alias);
    if (!issued) return apiError(context, 403, "suspended", "Address disabled");
    return context.json(issued);
  });
  app.delete("/tunnel", async (context) => {
    await service.remove(context.get("installation"));
    return context.body(null, 204);
  });
  app.onError((error, context) => {
    if (error instanceof TunnelNameTaken) return apiError(context, 409, "name_taken", "Address unavailable");
    if (error instanceof TunnelCapacityError) return apiError(context, 503, "capacity", "No free addresses");
    deps.log?.warn("tunnel relay: address operation failed", { installation: context.get("installation") });
    return apiError(context, 503, "unavailable", "Address service unavailable");
  });
  return app;
}
