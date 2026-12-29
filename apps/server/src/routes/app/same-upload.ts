import { sameFileInConversation } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Artifacts"];

const SameFile = z
  .object({
    id: scalar.uuid,
    version: z.number().int().positive(),
    title: scalar.text,
  })
  .openapi("SameUploadFile");

/**
 * Before an upload, the file this conversation already holds with the same bytes (`sameFileInConversation`): the apps
 * attach it again instead of uploading a copy, renamed or not (`packages/client/src/lib/same-upload.ts`).
 */
export function sameUploadRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.post(
    "/channels/{channelId}/files/same",
    {
      summary: "The conversation's file with these bytes",
      description:
        "A file of this conversation whose stored bytes have this SHA-256 and size, whatever its name, or null. Only for someone who reads the conversation; files in the trash and drafts past their time never match.",
      params: OrgParams.extend({ channelId: scalar.uuid }),
      body: objectBody({
        sha256: z
          .string()
          .regex(/^[0-9a-fA-F]{64}$/)
          .openapi({ description: "SHA-256 of the file's bytes, hex." }),
        size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      }),
      responses: returns.object({ file: SameFile.nullable() }),
    },
    async (c, { orgId, channelId }, userId) => {
      const { sha256, size } = c.req.valid("json");
      const file = await sameFileInConversation(deps.db, userId, orgId, { channelId, sha256, size });
      return c.json({ file }, 200);
    },
  );

  return app;
}
