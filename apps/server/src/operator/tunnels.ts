import { desc, eq, schema } from "@dougbot/db";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { compressJson } from "../http/compress";
import { apiError, errorResponse } from "../http/errors";
import { body, json } from "../routes/app/context";
import { tunnelService } from "../routes/tunnel-relay/service";
import type { OperatorDeps } from "./app";

const installations = schema.tunnelRelayInstallations;
const view = z.object({
  id: z.uuid(),
  hostname: z.string(),
  active: z.boolean(),
  suspended: z.boolean(),
  deleting: z.boolean(),
  lastConnectedAt: z.string().nullable(),
});

export function registerOperatorTunnels(api: OpenAPIHono, { db, config }: OperatorDeps) {
  const service = tunnelService(db, config);
  api.openapi(
    createRoute({
      method: "get",
      path: "/tunnel-relay/installations",
      tags: ["Operator"],
      summary: "Managed HTTPS addresses, newest registrations first",
      middleware: [compressJson] as const,
      request: { query: z.object({ offset: z.coerce.number().int().min(0).default(0) }) },
      responses: { 200: json(z.object({ installations: z.array(view) })) },
    }),
    async (context) => {
      const rows = await db
        .select({
          id: installations.id,
          tunnelId: installations.tunnelId,
          suspendedAt: installations.suspendedAt,
          deleting: installations.deleting,
          lastConnectedAt: installations.lastConnectedAt,
        })
        .from(installations)
        .orderBy(desc(installations.createdAt))
        .limit(100)
        .offset(context.req.valid("query").offset);
      return context.json(
        {
          installations: rows.map((row) => ({
            id: row.id,
            hostname: service.hostname(row.id),
            active: Boolean(row.tunnelId),
            suspended: Boolean(row.suspendedAt),
            deleting: row.deleting,
            lastConnectedAt: row.lastConnectedAt?.toISOString() ?? null,
          })),
        },
        200,
      );
    },
  );
  api.openapi(
    createRoute({
      method: "put",
      path: "/tunnel-relay/installations/{id}/standing",
      tags: ["Operator"],
      summary: "Suspend an address and remove its tunnel, or allow the installation to reconnect",
      request: { params: z.object({ id: z.uuid() }), body: body(z.object({ suspended: z.boolean() })) },
      responses: {
        200: json(z.object({ suspended: z.boolean(), cleanupPending: z.boolean() })),
        404: errorResponse("No such installation"),
      },
    }),
    async (context) => {
      const { id } = context.req.valid("param");
      const { suspended } = context.req.valid("json");
      const [row] = await db
        .update(installations)
        .set({ suspendedAt: suspended ? new Date() : null, ...(suspended ? { deleting: true } : {}) })
        .where(eq(installations.id, id))
        .returning({ deleting: installations.deleting });
      if (!row) return apiError(context, 404, "not_found", "No such installation");
      const cleanupPending =
        row.deleting &&
        !(await service.remove(id).then(
          () => true,
          () => false,
        ));
      return context.json({ suspended, cleanupPending }, 200);
    },
  );
}
