import type { Context, MiddlewareHandler } from "hono";
import type { Logger } from "../logger";
import { routeOf } from "./errors";

/**
 * How long each API route takes, kept in memory and written to the log every few minutes: the route as registered
 * (`/api/app/organizations/:orgId/channels`, never a path with ids), its method, how many answers of each status
 * class and the p50/p95/max of the time to the answer's headers. Numbers only, never a body, a query or an id, so it
 * may also go to the operator (ADR 0056). A route keeps its last `SAMPLES_PER_ROUTE` durations; a dump empties it.
 */

/** The durations each route keeps between dumps: enough for a stable p95, bounded however busy the route is. */
export const SAMPLES_PER_ROUTE = 512;
/** Routes kept between dumps; past it a new route counts under `OTHER_ROUTE` (a scan of random paths can't grow it). */
export const MAX_ROUTES = 600;
export const OTHER_ROUTE = "(other)";
/** Requests at or above this duration emit a structured warning log (route template & timings only, never PII). */
export const SLOW_REQUEST_MS = 500;

export interface RouteTiming {
  method: string;
  route: string;
  count: number;
  /** Answers by status class: `2xx`, `3xx`, `4xx`, `5xx`. */
  statuses: Record<string, number>;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

interface Bucket {
  count: number;
  statuses: Record<string, number>;
  samples: number[];
  /** Where the next sample goes once `samples` is full (a ring). */
  next: number;
  maxMs: number;
}

export interface RouteTimings {
  record(method: string, route: string, status: number, ms: number): void;
  /** The routes as they stand, slowest p95 first; `take` also empties them. */
  snapshot(): RouteTiming[];
  take(): RouteTiming[];
  middleware: MiddlewareHandler;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

const round = (ms: number) => Math.round(ms * 10) / 10;
const STATUS_CLASSES = ["0xx", "1xx", "2xx", "3xx", "4xx", "5xx"] as const;

export function createRouteTimings(
  options: { now?: () => number; log?: Pick<Logger, "warn">; slowMs?: number } = {},
): RouteTimings {
  const now = options.now ?? (() => performance.now());
  const slowMs = options.slowMs ?? SLOW_REQUEST_MS;
  let byMethod = new Map<string, Map<string, Bucket>>();
  let totalRoutes = 0;

  function record(method: string, route: string, status: number, ms: number) {
    let routes = byMethod.get(method);
    if (!routes) {
      routes = new Map();
      byMethod.set(method, routes);
    }
    let bucket = routes.get(route);
    if (!bucket) {
      const target = totalRoutes >= MAX_ROUTES ? OTHER_ROUTE : route;
      bucket = routes.get(target);
      if (!bucket) {
        bucket = { count: 0, statuses: {}, samples: [], next: 0, maxMs: 0 };
        routes.set(target, bucket);
        totalRoutes += 1;
      }
    }
    bucket.count += 1;
    const statusClass = STATUS_CLASSES[(status / 100) | 0] ?? `${Math.floor(status / 100)}xx`;
    bucket.statuses[statusClass] = (bucket.statuses[statusClass] ?? 0) + 1;
    if (bucket.samples.length < SAMPLES_PER_ROUTE) bucket.samples.push(ms);
    else {
      bucket.samples[bucket.next] = ms;
      bucket.next = (bucket.next + 1) % SAMPLES_PER_ROUTE;
    }
    if (ms > bucket.maxMs) bucket.maxMs = ms;
  }

  function summarize(from: Map<string, Map<string, Bucket>>): RouteTiming[] {
    const out: RouteTiming[] = [];
    for (const [method, routes] of from) {
      for (const [route, bucket] of routes) {
        const sorted = [...bucket.samples].sort((a, b) => a - b);
        out.push({
          method,
          route,
          count: bucket.count,
          statuses: { ...bucket.statuses },
          p50Ms: round(percentile(sorted, 0.5)),
          p95Ms: round(percentile(sorted, 0.95)),
          maxMs: round(bucket.maxMs),
        });
      }
    }
    return out.sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count);
  }

  const middleware: MiddlewareHandler = async (c: Context, next) => {
    const started = now();
    try {
      await next();
    } finally {
      // A thrown error is answered by `onError` after this; it reads as the 500 it becomes.
      const status = c.error && c.res.status < 500 ? 500 : c.res.status;
      const ms = now() - started;
      const method = c.req.method;
      const route = routeOf(c);
      record(method, route, status, ms);
      if (ms >= slowMs) {
        options.log?.warn("slow http request", {
          method,
          route,
          status,
          ms: round(ms),
          requestId: (c.var as { requestId?: string }).requestId,
        });
      }
    }
  };

  return {
    record,
    middleware,
    snapshot: () => summarize(byMethod),
    take: () => {
      const taken = byMethod;
      byMethod = new Map();
      totalRoutes = 0;
      return summarize(taken);
    },
  };
}
