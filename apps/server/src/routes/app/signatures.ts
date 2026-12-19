import {
  declineSignature,
  getSavedSignature,
  prepareSignatureImage,
  removeSavedSignature,
  requireActiveMembership,
  SIGNATURE_IMAGE_LIMITS,
  SIGNATURE_LIMITS,
  signRequest,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  security,
} from "./context";

const tags = ["Chat"];

const SignatureRequest = z
  .object({
    id: z.uuid(),
    agentId: z.uuid(),
    runId: z.uuid(),
    state: z.enum(["waiting", "signed", "declined", "expired"]),
    file: z.object({ id: z.uuid(), kind: z.enum(["pdf", "document"]), title: z.string() }),
    signedFile: z
      .object({ id: z.uuid(), title: z.string() })
      .optional()
      .openapi({ description: "The signed copy, saved in the conversation's files." }),
    resumed: z.boolean().optional(),
    until: z.string(),
    endedAt: z.string().optional(),
  })
  .openapi("SignatureRequest");

const SavedSignature = z
  .object({
    png: z.string().openapi({ description: "The clean signature PNG, base64 (dark ink on transparent)." }),
    updatedAt: z.string(),
  })
  .openapi("SavedSignature");

const RequestParams = OrgParams.extend({ requestId: z.uuid() });

/** Base64 of at most `SIGNATURE_LIMITS.bytes`. */
const MAX_BASE64 = Math.ceil(SIGNATURE_LIMITS.bytes / 3) * 4;

/** Base64 of at most `SIGNATURE_IMAGE_LIMITS.bytes`, with a `data:` URL prefix's room. */
const MAX_IMAGE_BASE64 = Math.ceil(SIGNATURE_IMAGE_LIMITS.bytes / 3) * 4 + 128;

/** Inputs an uploaded signature picture becomes: one per person every few minutes. */
const SIGNATURE_IMAGES_PER_HOUR = 120;

/**
 * Draw to sign (docs/adr/doug-0171-draw-to-sign.md): the person an agent asked (`request_signature`) signs on its card
 * with a drawing, an uploaded picture turned into clean ink, or their saved signature, or says no. Anyone else's
 * request doesn't exist for them. A person also reads, removes and (by signing with `save`) keeps their own signature
 * in the workspace.
 */
export function signatureRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const files = () => {
    const artifacts = deps.extras?.artifacts;
    const live = deps.extras?.live;
    if (!artifacts || !live) throw new Error("files are not configured on this server");
    return { artifacts, live };
  };

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/signature-image",
      tags,
      security,
      summary: "Turn an uploaded picture of a signature into clean ink on transparent (a PNG)",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            imageBase64: z
              .string()
              .min(1)
              .max(MAX_IMAGE_BASE64)
              .openapi({ description: "The picture in base64 (PNG, JPEG or WebP; a data: URL prefix is accepted)." }),
          }),
        ),
      },
      responses: {
        200: json(z.object({ png: z.string().openapi({ description: "The processed signature PNG, base64." }) })),
        429: errorResponse("Too many signature pictures"),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      await requireActiveMembership(db, userId, orgId);
      if (
        !(
          await adapters.rateLimiter.consume(`signature-image:${userId}`, {
            limit: SIGNATURE_IMAGES_PER_HOUR,
            windowMs: 3600_000,
          })
        ).allowed
      ) {
        return apiError(c, 429, "rate_limited", "Too many signature pictures. Try again later.");
      }
      const raw = c.req.valid("json").imageBase64.replace(/^data:image\/[\w.+-]+;base64,/i, "");
      const png = await prepareSignatureImage(new Uint8Array(Buffer.from(raw, "base64")));
      return c.json({ png: Buffer.from(png).toString("base64") }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/signature-requests/{requestId}/sign",
      tags,
      security,
      summary: "Sign a file an agent asked you to sign, with your signature; the agent continues",
      request: {
        params: RequestParams,
        body: body(
          z.object({
            png: z.string().min(16).max(MAX_BASE64).openapi({ description: "The signature: a PNG, base64." }),
            timeZone: z.string().max(64).optional().openapi({ description: "For the date written under it." }),
            save: z
              .boolean()
              .optional()
              .openapi({ description: "Keep this signature for your next Sign cards in the workspace." }),
          }),
        ),
      },
      responses: { 200: json(SignatureRequest), ...errors },
    }),
    async (c) => {
      const { orgId, requestId } = c.req.valid("param");
      const { png, timeZone, save } = c.req.valid("json");
      const signed = await signRequest(
        { db, pubsub: adapters.pubsub, ...files() },
        {
          orgId,
          userId: c.get("user").id,
          requestId,
          png: new Uint8Array(Buffer.from(png.replace(/^data:image\/png;base64,/, ""), "base64")),
          timeZone: timeZone ?? null,
          save: save === true,
        },
      );
      return c.json(signed, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/me/signature",
      tags,
      security,
      summary: "Your saved signature in this workspace, or null",
      request: { params: OrgParams },
      responses: { 200: json(SavedSignature.nullable()), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const saved = await getSavedSignature(db, orgId, c.get("user").id);
      return c.json(saved, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/me/signature",
      tags,
      security,
      summary: "Forget your saved signature in this workspace",
      request: { params: OrgParams },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      await removeSavedSignature(db, orgId, c.get("user").id);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/signature-requests/{requestId}/decline",
      tags,
      security,
      summary: "Don't sign now; the agent asks what should change",
      request: { params: RequestParams },
      responses: { 200: json(SignatureRequest), ...errors },
    }),
    async (c) => {
      const { orgId, requestId } = c.req.valid("param");
      const card = await declineSignature(
        { db, pubsub: adapters.pubsub },
        { orgId, userId: c.get("user").id, requestId },
      );
      return c.json(card, 200);
    },
  );

  return app;
}
