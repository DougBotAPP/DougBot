import {
  buildTelemetryReport,
  isAgentesCloud,
  NotFoundError,
  pinnedOwner,
  setTelemetryEnabled,
  telemetryState,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { ClientVitalsReport, clientVitals } from "../../client-vitals";
import { telemetryFacts } from "../../telemetry";
import {
  type AppDeps,
  body,
  createAppRouter,
  described,
  errors,
  json,
  noContent,
  objectBody,
  requireSession,
  scalar,
  security,
} from "./context";

const tags = ["System"];

const Size = z.object({
  cpus: scalar.integer,
  memoryGb: scalar.number,
  diskGb: scalar.number,
  limit: z
    .object({ cpus: scalar.integer, memoryGb: scalar.number })
    .optional()
    .openapi({ description: "What the process may use of the machine, when less (a container's limits)." }),
});
const Load = z
  .object({
    loadAvg: scalar.number,
    loadPeak: scalar.number,
    memoryAvg: scalar.number,
    memoryPeak: scalar.number,
    hours: scalar.number,
  })
  .nullable();

const BrowserTraffic = z
  .object({
    upMb: scalar.integer,
    downMb: scalar.integer,
    hours: scalar.number,
    computers: scalar.integer,
  })
  .nullable()
  .openapi({
    description:
      "What the agents' browsers on these computers sent and received over the last day, in MB (10^6 bytes), as their Chrome counts each request's headers and body, with the `hours` counted on average and how many of them said. Null when none did.",
  });

const Report = z
  .object({
    report: z.literal(1),
    instance: described.text("Random, made at the first start: the report's only id."),
    version: scalar.text,
    edition: z.enum(["selfhost", "cloud"]),
    install: z.enum(["docker", "native", "desktop"]),
    os: scalar.text,
    arch: scalar.text,
    uptimeHours: scalar.number,
    host: z.object({ size: Size, container: scalar.boolean, load: Load }),
    organizations: scalar.integer,
    people: z.object({
      total: scalar.integer,
      active1d: scalar.integer,
      active7d: scalar.integer,
      active30d: scalar.integer,
    }),
    agents: scalar.integer,
    computers: z.array(
      z.object({
        kind: z.enum(["connected", "host", "managed"]),
        os: scalar.text,
        arch: scalar.text,
        size: Size.nullable(),
        count: described.integer("How many computers are of this kind, system and size."),
        agents: scalar.integer,
        load: Load,
        browserTraffic: BrowserTraffic,
      }),
    ),
    lastDay: z.object({
      runs: scalar.integer,
      toolCalls: scalar.integer,
      desktopMinutes: scalar.integer,
      terminalMinutes: scalar.integer,
      models: z.array(
        z.object({
          provider: scalar.text,
          model: scalar.text,
          calls: scalar.integer,
          inputTokens: scalar.integer,
          outputTokens: scalar.integer,
        }),
      ),
    }),
  })
  .openapi("TelemetryReport");

const Telemetry = z
  .object({
    enabled: described.boolean("The owner's switch."),
    envOff: described.boolean("`TELEMETRY=off` on the server: nothing is sent, whatever the switch."),
    report: Report.openapi({ description: "Exactly what the next report sends." }),
  })
  .openapi("ServerTelemetry");

/** The usage report's switch (ADR 0060 §5): only the installation's pinned owner, never on DougBot itself. */
export function telemetryRoutes(deps: AppDeps) {
  const { db, config } = deps;
  const app = createAppRouter(deps);
  app.use("/telemetry", requireSession(deps.auth));

  const requireOwner = async (userId: string) => {
    if (isAgentesCloud(config.PUBLIC_URL) || (await pinnedOwner(db)) !== userId) throw new NotFoundError("Not found");
  };
  const view = async () => ({
    enabled: (await telemetryState(db)).enabled,
    envOff: config.TELEMETRY === "off",
    report: await buildTelemetryReport(db, telemetryFacts(config)),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/telemetry",
      tags,
      summary: "The usage report's switch, and the next report",
      description:
        "404 for everyone but the installation's owner (its first account, kept once it is gone), and on DougBot itself.",
      security,
      responses: { 200: json(Telemetry), 401: errors[401], 404: errors[404] },
    }),
    async (c) => {
      await requireOwner(c.get("user").id);
      return c.json(await view(), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/telemetry",
      tags,
      summary: "Turn the usage report on or off",
      security,
      request: { body: objectBody({ enabled: scalar.boolean }) },
      responses: { 200: json(Telemetry), 401: errors[401], 404: errors[404] },
    }),
    async (c) => {
      await requireOwner(c.get("user").id);
      await setTelemetryEnabled(db, c.req.valid("json").enabled);
      return c.json(await view(), 200);
    },
  );

  /** An app's reports: about one at each start and each return to it, numbers only. */
  const CLIENT_VITALS_PER_USER = { limit: 30, windowMs: 60_000 };
  app.use("/client-vitals", requireSession(deps.auth));
  app.openapi(
    createRoute({
      method: "post",
      path: "/client-vitals",
      tags,
      summary: "How fast an app ran: its cold start, startup steps, JavaScript stalls, heap and reads per return",
      description:
        "Summed up once a minute into the server's log (`client startups`, `client vitals`), with nobody's id (ADR 0268 §7). Past the per-person limit a report is dropped, still answered 204.",
      security,
      request: { body: body(ClientVitalsReport) },
      responses: { 204: noContent[204], 401: errors[401] },
    }),
    async (c) => {
      const limit = await deps.adapters.rateLimiter.consume(
        `client-vitals:${c.get("user").id}`,
        CLIENT_VITALS_PER_USER,
      );
      if (limit.allowed) clientVitals.add(c.req.valid("json"));
      return c.body(null, 204);
    },
  );

  return app;
}
