import {
  askHomeWidgetForToken,
  type HomeWidgetDeps,
  runHomeWidgetActionForToken,
  snapshotForToken,
  syncStateForToken,
  ValidationError,
} from "@dougbot/engine";
import { HOME_WIDGET_LIMITS } from "@dougbot/ui/home-widgets";
import type { Context } from "hono";
import { Hono } from "hono";
import { requestLimitIp } from "../http/client-ip";
import { apiError, domainErrorResponse } from "../http/errors";
import type { AppDeps } from "./app/context";

const HASH_ID_CACHE_MAX = 2048;
const hashIdCache = new Map<string, string>();
function hashId(value: string): string {
  const cached = hashIdCache.get(value);
  if (cached !== undefined) return cached;
  const hashed = new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 16);
  if (value.length <= 256) {
    if (hashIdCache.size >= HASH_ID_CACHE_MAX) hashIdCache.clear();
    hashIdCache.set(value, hashed);
  }
  return hashed;
}
const stripWeak = (value: string) =>
  value.length >= 2 && (value.charCodeAt(0) === 87 || value.charCodeAt(0) === 119) && value.charCodeAt(1) === 47
    ? value.slice(2)
    : value;
const normEtag = (value: string) => stripWeak(value.trim());
function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header === etag) return true;
  const target = normEtag(etag);
  if (header === target) return true;
  if (!header.includes(",")) {
    const candidate = header.trim();
    return candidate === "*" || stripWeak(candidate) === target;
  }
  for (const part of header.split(",")) {
    const candidate = part.trim();
    if (candidate === "*" || stripWeak(candidate) === target) return true;
  }
  return false;
}
const keyOfToken = (token: string) => hashId(token);

function requestIdOf(c: Context): string {
  return c.req.header("x-request-id") || Bun.randomUUIDv7();
}

async function readJson(c: Context, maxBytes: number): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw new ValidationError("Request body is too large", "home_widget.too_large", { field: "body", maxBytes });
  }
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ValidationError("Send a JSON object", "home_widget.invalid_request", { field: "body" });
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError("Invalid JSON body", "home_widget.invalid_request", { field: "body" });
  }
}

function errorResponse(c: Context, error: unknown, requestId: string) {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "Request failed";
  const params = (error as { params?: Record<string, unknown> } | null)?.params;
  if (code === "home_widget.token_invalid" || code === "unauthorized") {
    return apiError(c, 401, String(code), message);
  }
  if (code === "home_widget.permission_required" || code === "home_widget.forbidden") {
    return apiError(c, 403, String(code), message, params);
  }
  if (code === "home_widget.too_large") return apiError(c, 413, String(code), message, params);
  if (
    code === "home_widget.invalid_spec" ||
    code === "home_widget.invalid_state" ||
    code === "home_widget.invalid_request"
  ) {
    return apiError(c, 422, String(code), message, params);
  }
  if (code === "home_widget.question_limit" || code === "home_widget.rate_limited") {
    return apiError(c, 429, String(code), message, params);
  }
  if (code === "home_widget.budget_exceeded") return apiError(c, 409, String(code), message, params);
  const mapped = domainErrorResponse(error, c);
  if (mapped) return mapped;
  c.header("x-request-id", requestId);
  return apiError(c, 500, "internal_error", "Request failed");
}

function tooMany(c: Context, resetAt: Date) {
  const retry = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000));
  c.header("retry-after", String(retry));
  return apiError(c, 429, "home_widget.rate_limited", "Too many requests", { retryAfter: retry });
}

/**
 * Runtime routes for native widgets and installation tokens (docs/adr/doug-0191-douggy-widgets.md §7.3). Auth is
 * the per-widget installation token, never the browser session cookie; no CORS; logs never carry token or content.
 */
export function homeWidgetRuntimeRoutes(deps: AppDeps) {
  const app = new Hono();
  const wd = (requestId: string): HomeWidgetDeps => ({
    db: deps.db,
    pubsub: deps.adapters.pubsub,
    log: (event) =>
      deps.log?.info("home widget runtime", {
        requestId,
        ...event,
      }),
  });

  const guard = async (
    c: Context,
    requestId: string,
    token: string,
    route: string,
    limit: { token: number; ip: number },
    fn: () => Promise<Response>,
  ) => {
    const started = Date.now();
    const tokenKey = keyOfToken(token);
    const ipKey = hashId(requestLimitIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES));
    try {
      if (!deps.config.HOME_WIDGETS)
        return apiError(c, 404, "home_widgets.off", "Douggy Widgets are disabled on this server");
      const perToken = await deps.adapters.rateLimiter.consume(`hw:${route}:token:${tokenKey}`, {
        limit: limit.token,
        windowMs: 60_000,
      });
      if (!perToken.allowed) {
        deps.log?.warn("home widget runtime", {
          requestId,
          route,
          errorCode: "rate_limited",
          latencyMs: Date.now() - started,
        });
        return tooMany(c, perToken.resetAt);
      }
      const perIp = await deps.adapters.rateLimiter.consume(`hw:${route}:ip:${ipKey}`, {
        limit: limit.ip,
        windowMs: 60_000,
      });
      if (!perIp.allowed) {
        deps.log?.warn("home widget runtime", {
          requestId,
          route,
          errorCode: "rate_limited",
          latencyMs: Date.now() - started,
        });
        return tooMany(c, perIp.resetAt);
      }
      const res = await fn();
      c.header("x-request-id", requestId);
      deps.log?.info("home widget runtime", {
        requestId,
        route,
        installId: tokenKey,
        status: res.status,
        latencyMs: Date.now() - started,
      });
      return res;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      deps.log?.warn("home widget runtime", {
        requestId,
        route,
        installId: tokenKey,
        errorCode: typeof code === "string" ? code : "internal_error",
        latencyMs: Date.now() - started,
      });
      const res = errorResponse(c, error, requestId);
      c.header("x-request-id", requestId);
      return res;
    }
  };

  app.get("/:token/snapshot", (c) => {
    const requestId = requestIdOf(c);
    const token = c.req.param("token");
    const route = "snapshot";
    return guard(c, requestId, token, route, { token: 120, ip: 300 }, async () => {
      const locked = c.req.query("locked") === "1";
      const theme = c.req.query("theme") === "light" ? "light" : "dark";
      const { snapshot, etag } = await snapshotForToken(wd(requestId), token, { locked, theme });
      const headers = {
        ETag: etag,
        "Cache-Control": "private, no-store",
        "Content-Type": "application/json; charset=UTF-8",
      };
      if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
      return c.body(JSON.stringify(snapshot), 200, headers);
    });
  });

  app.post("/:token/state", (c) => {
    const requestId = requestIdOf(c);
    const token = c.req.param("token");
    const route = "state";
    return guard(c, requestId, token, route, { token: 120, ip: 300 }, async () => {
      const body = await readJson(c, HOME_WIDGET_LIMITS.stateBytes);
      const result = await syncStateForToken(wd(requestId), token, body.ops);
      return c.json(result, 200, { "Cache-Control": "private, no-store" });
    });
  });

  app.post("/:token/actions/:actionKey", (c) => {
    const requestId = requestIdOf(c);
    const token = c.req.param("token");
    const route = "action";
    return guard(c, requestId, token, route, { token: 60, ip: 180 }, async () => {
      const body = await readJson(c, HOME_WIDGET_LIMITS.actionBytes);
      const result = await runHomeWidgetActionForToken(wd(requestId), token, c.req.param("actionKey"), {
        confirm: body.confirm === true,
        ops: body.ops,
      });
      return c.json(result, 200, { "Cache-Control": "private, no-store" });
    });
  });

  app.post("/:token/ask", (c) => {
    const requestId = requestIdOf(c);
    const token = c.req.param("token");
    const route = "ask";
    return guard(c, requestId, token, route, { token: 20, ip: 60 }, async () => {
      const body = await readJson(c, HOME_WIDGET_LIMITS.actionBytes);
      const result = await askHomeWidgetForToken(wd(requestId), token, body.question);
      return c.json(result, 200, { "Cache-Control": "private, no-store" });
    });
  });

  app.all("*", (c) => {
    if (!deps.config.HOME_WIDGETS)
      return apiError(c, 404, "home_widgets.off", "Douggy Widgets are disabled on this server");
    return apiError(c, 404, "not_found", "Route not found");
  });

  return app;
}
