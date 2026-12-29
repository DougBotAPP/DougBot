import { LEGAL_SERVICES, legalFacts } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, createAppRouter, scalar } from "./context";

const tags = ["System"];

const LegalResponse = z
  .object({
    companyName: scalar.nullableText,
    taxId: scalar.nullableText,
    address: scalar.nullableText,
    dpoName: scalar.nullableText,
    dpoEmail: scalar.nullableText,
    serverLocation: scalar.nullableText,
    logRetention: scalar.nullableText,
    backupRetentionDays: scalar.integer,
    voiceRetentionDays: scalar.integer,
    draft: scalar.boolean,
    backup: scalar.boolean,
    storage: z.enum(["s3", "disk", "database"]),
    telemetryForced: scalar.boolean,
    companyRequestsRetentionDays: scalar.nullableInteger,
    services: z.object(
      Object.fromEntries(LEGAL_SERVICES.map((key) => [key, scalar.boolean])) as Record<
        (typeof LEGAL_SERVICES)[number],
        z.ZodBoolean
      >,
    ),
  })
  .openapi("LegalFacts");

const route = createRoute({
  method: "get",
  path: "/legal",
  tags,
  summary: "The company details the legal pages fill in",
  description:
    "Public, nothing secret. The Terms of Use and the Privacy Policy (`/termos`, `/privacidade`) read this to fill the fields that belong to the company that runs the installation (`LEGAL_*`). A field the server has no setting for is null, and the pages show `[a preencher]` in its place. The booleans (`draft`, `backup`, `telemetryForced`, `services`) say which paragraphs and Annex II rows apply to this installation: whether a service is on, never its key or address. Not the text of the documents: that ships with the app, from `docs/legal/`.",
  responses: { 200: { description: "OK", content: { "application/json": { schema: LegalResponse } } } },
});

/** The Terms of Use and the Privacy Policy: what the server fills into them. */
export function legalRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);

  app.openapi(route, async (c) => c.json(legalFacts(deps.config), 200));
  return app;
}
