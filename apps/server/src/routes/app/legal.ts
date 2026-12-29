import { createHash } from "node:crypto";
import { LEGAL_SERVICES, legalFacts } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, createAppRouter } from "./context";

const tags = ["System"];

const LegalResponse = z
  .object({
    companyName: z.string().nullable(),
    taxId: z.string().nullable(),
    address: z.string().nullable(),
    dpoName: z.string().nullable(),
    dpoEmail: z.string().nullable(),
    serverLocation: z.string().nullable(),
    logRetention: z.string().nullable(),
    backupRetentionDays: z.number().int(),
    voiceRetentionDays: z.number().int(),
    draft: z.boolean(),
    backup: z.boolean(),
    storage: z.enum(["s3", "disk", "database"]),
    telemetryForced: z.boolean(),
    companyRequestsRetentionDays: z.number().int().nullable(),
    services: z.object(
      Object.fromEntries(LEGAL_SERVICES.map((key) => [key, z.boolean()])) as Record<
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

/** Weak ETag comparison for `If-None-Match` (RFC 9110 §13.1.2). */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header === etag) return true;
  const target = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const raw of header.split(",")) {
    const part = raw.trim();
    if (part === "*" || part === etag || (part.startsWith("W/") ? part.slice(2) : part) === target) return true;
  }
  return false;
}

/** The Terms of Use and the Privacy Policy: what the server fills into them. */
export function legalRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const body = JSON.stringify(legalFacts(deps.config));
  const etag = `W/"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
  const cacheControl = "public, max-age=3600";

  app.openapi(route, (c) => {
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, { etag, "cache-control": cacheControl }) as never;
    }
    return c.body(body, 200, {
      etag,
      "cache-control": cacheControl,
      "content-type": "application/json; charset=UTF-8",
    }) as never;
  });
  return app;
}
