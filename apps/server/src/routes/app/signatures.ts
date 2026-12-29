import { declineSignature, SIGNATURE_LIMITS, signRequest } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { requestIp } from "../../http/client-ip";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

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

const RequestParams = OrgParams.extend({ requestId: z.uuid() });

/** Base64 of at most `SIGNATURE_LIMITS.bytes`. */
const MAX_BASE64 = Math.ceil(SIGNATURE_LIMITS.bytes / 3) * 4;
const DATA_PNG_PREFIX = "data:image/png;base64,";

/** Decodes a base64 PNG (with or without its data URL prefix) into a zero-copy `Uint8Array` view. */
export function decodeSignaturePng(png: string): Uint8Array {
  const raw = png.startsWith(DATA_PNG_PREFIX) ? png.slice(DATA_PNG_PREFIX.length) : png;
  const buf = Buffer.from(raw, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Draw to sign (docs/adr/doug-0171-draw-to-sign.md): the person an agent asked (`request_signature`) signs on its card
 * with a drawing, or says no. Anyone else's request doesn't exist for them.
 */
export function signatureRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const files = () => {
    const artifacts = deps.extras?.artifacts;
    const live = deps.extras?.live;
    if (!artifacts || !live) throw new Error("files are not configured on this server");
    return { artifacts, live };
  };

  endpoints.post(
    "/organizations/{orgId}/signature-requests/{requestId}/sign",
    {
      summary: "Sign a file an agent asked you to sign, with your drawn signature; the agent continues",
      request: {
        params: RequestParams,
        body: body(
          z.object({
            png: z.string().min(16).max(MAX_BASE64).openapi({ description: "The drawing: a PNG, base64." }),
            timeZone: z.string().max(64).optional().openapi({ description: "For the date written under it." }),
          }),
        ),
      },
      responses: { 200: json(SignatureRequest), ...errors },
    },
    async (c) => {
      const { orgId, requestId } = c.req.valid("param");
      const { png, timeZone } = c.req.valid("json");
      const signed = await signRequest(
        { db, pubsub: adapters.pubsub, ...files() },
        {
          orgId,
          userId: c.get("user").id,
          requestId,
          png: decodeSignaturePng(png),
          ip: requestIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES),
          timeZone: timeZone ?? null,
        },
      );
      return c.json(signed, 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/signature-requests/{requestId}/decline",
    {
      summary: "Don't sign now; the agent asks what should change",
      request: { params: RequestParams },
      responses: { 200: json(SignatureRequest), ...errors },
    },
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
