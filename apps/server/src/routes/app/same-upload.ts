import { sameFileInConversation } from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

const tags = ["Artifacts"];

const SameFile = z
  .object({
    id: z.uuid(),
    version: z.number().int().positive(),
    title: z.string(),
  })
  .openapi("SameUploadFile");

/**
 * Before an upload, the file this conversation already holds with the same bytes (`sameFileInConversation`): the apps
 * attach it again instead of uploading a copy, renamed or not (`packages/client/src/lib/same-upload.ts`).
 */
export function sameUploadRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/channels/{channelId}/files/same",
      tags,
      security,
      summary: "The conversation's file with these bytes",
      description:
        "A file of this conversation whose stored bytes have this SHA-256 and size, whatever its name, or null. Only for someone who reads the conversation; files in the trash and drafts past their time never match.",
      request: {
        params: OrgParams.extend({ channelId: z.uuid() }),
        body: body(
          z.object({
            sha256: z
              .string()
              .regex(/^[0-9a-fA-F]{64}$/)
              .openapi({ description: "SHA-256 of the file's bytes, hex." }),
            size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
          }),
        ),
      },
      responses: { 200: json(z.object({ file: SameFile.nullable() })), ...errors },
    }),
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const { sha256, size } = c.req.valid("json");
      const file = await sameFileInConversation(deps.db, c.get("user").id, orgId, { channelId, sha256, size });
      return c.json({ file }, 200);
    },
  );

  return app;
}
