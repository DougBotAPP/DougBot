import { probeSecondBrain } from "@dougbot/engine";
import type { Edition } from "@dougbot/modules";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";

const HealthResponse = z
  .object({
    status: z.enum(["ok", "degraded", "draining"]),
    version: z.string().openapi({ example: "0.1.0" }),
    edition: z.enum(["selfhost", "cloud"]),
    secondBrain: z.enum(["qmd", "portable", "unavailable"]).openapi({
      description: "Synthetic memory ranking check in this process. No workspace data or model calls.",
    }),
    database: z.enum(["ok", "unreachable"]),
    modules: z.array(z.string()).openapi({ description: "Extra modules loaded by this edition." }),
    restart: z.enum(["waiting", "ready"]).optional().openapi({
      description:
        "Only after a restart was announced (SIGUSR2, ADR doug-0005): `waiting` while agents' work still runs here (each run stops at its next step), `ready` once nothing does.",
    }),
  })
  .openapi("Health");

const route = createRoute({
  method: "get",
  path: "/health",
  tags: ["System"],
  summary: "Health check",
  description:
    "Liveness and readiness probe. 200 when the database is reachable, 503 otherwise, and 503 (`draining`) once the server is shutting down.",
  responses: {
    200: { description: "Healthy", content: { "application/json": { schema: HealthResponse } } },
    503: {
      description: "Database unreachable, or shutting down",
      content: { "application/json": { schema: HealthResponse } },
    },
  },
});

export interface HealthDeps {
  version: string;
  edition: Edition;
  modules: string[];
  pingDatabase: () => Promise<void>;
  /** True once the server is shutting down (`SHUTDOWN_DELAY_MS`): a proxy's health check stops sending requests here. */
  draining?: () => boolean;
  /** A restart announced ahead (ADR doug-0005): null when none was. */
  restart?: () => "waiting" | "ready" | null;
  /** Override for `probeSecondBrain` caching in tests; absent: this process's cached verdict. */
  memoryHealth?: () => ReturnType<typeof probeSecondBrain>;
}

/** How long to wait before re-probing when `probeSecondBrain` returned `"unavailable"`. */
export const SECOND_BRAIN_UNAVAILABLE_REPROBE_MS = 60_000;

/**
 * Readiness remains independent of optional search acceleration. `probeSecondBrain()` only tests static
 * in-process `bun:sqlite` FTS5 support: once it succeeds (`mode !== "unavailable"`), cache the verdict for
 * the process lifetime so repeated `/api/health` calls never spin up synchronous SQLite databases on the
 * event loop every minute. Only re-probe every 60 s when `"unavailable"`.
 */
export function createMemoryHealth(
  probe: () => ReturnType<typeof probeSecondBrain> = probeSecondBrain,
  now: () => number = () => performance.now(),
) {
  let recall: { at: number; mode: ReturnType<typeof probeSecondBrain> } | undefined;
  return () => {
    if (recall && recall.mode !== "unavailable") return recall.mode;
    const t = now();
    if (!recall || t - recall.at >= SECOND_BRAIN_UNAVAILABLE_REPROBE_MS) recall = { at: t, mode: probe() };
    return recall.mode;
  };
}

const defaultMemoryHealth = createMemoryHealth();

/**
 * Single-flight database ping coalescing per health endpoint: concurrent `/api/health` probes share one in-flight
 * `pingDatabase()` promise (cleared as soon as it settles, so sequential checks have zero staleness).
 */
function createHealthReader(deps: HealthDeps) {
  let inflightPing: Promise<"ok" | "unreachable"> | null = null;
  const ping = () => {
    if (!inflightPing) {
      inflightPing = deps
        .pingDatabase()
        .then(() => "ok" as const)
        .catch(() => "unreachable" as const)
        .finally(() => {
          inflightPing = null;
        });
    }
    return inflightPing;
  };
  return async () => {
    const database = await ping();
    const draining = deps.draining?.() === true;
    const restart = deps.restart?.() ?? null;
    return {
      status: draining ? ("draining" as const) : database === "ok" ? ("ok" as const) : ("degraded" as const),
      version: deps.version,
      secondBrain: (deps.memoryHealth ?? defaultMemoryHealth)(),
      edition: deps.edition,
      database,
      modules: deps.modules,
      ...(restart ? { restart } : {}),
    };
  };
}

export function registerHealth(app: OpenAPIHono, deps: HealthDeps) {
  const readHealth = createHealthReader(deps);
  app.openapi(route, async (c) => {
    const body = await readHealth();
    return body.status === "ok" ? c.json(body, 200) : c.json(body, 503);
  });
}

/**
 * All the HTTP a worker process answers (`SERVER_ROLE=worker`): `/api/health` as the app does, for its container's
 * health check, and a 404 for anything else.
 */
export function workerHealth(deps: HealthDeps) {
  const readHealth = createHealthReader(deps);
  return async (req: Request) => {
    if (new URL(req.url).pathname !== "/api/health") return new Response("Not found\n", { status: 404 });
    const body = await readHealth();
    return Response.json(body, { status: body.status === "ok" ? 200 : 503 });
  };
}
