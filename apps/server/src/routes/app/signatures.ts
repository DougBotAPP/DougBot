import { declineSignature, SIGNATURE_LIMITS, signRequest } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { requestIp } from "../../http/client-ip";
import { type AppDeps, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Chat"];

const SignatureRequest = z
  .object({
    id: scalar.uuid,
    agentId: scalar.uuid,
    runId: scalar.uuid,
    state: z.enum(["waiting", "signed", "declined", "expired"]),
    file: z.object({ id: scalar.uuid, kind: z.enum(["pdf", "document"]), title: scalar.text }),
    signedFile: z
      .object({ id: scalar.uuid, title: scalar.text })
      .optional()
      .openapi({ description: "The signed copy, saved in the conversation's files." }),
    resumed: scalar.optionalBoolean,
    until: scalar.text,
    endedAt: scalar.optionalText,
  })
  .openapi("SignatureRequest");

const RequestParams = OrgParams.extend({ requestId: scalar.uuid });

/** Base64 of at most `SIGNATURE_LIMITS.bytes`. */
const MAX_BASE64 = Math.ceil(SIGNATURE_LIMITS.bytes / 3) * 4;

/**
 * Draw to sign (docs/adr/doug-0171-draw-to-sign.md): the person an agent asked (`request_signature`) signs on its card
 * with a drawing, or says no. Anyone else's request doesn't exist for them.
 */
export function signatureRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const files = () => {
    const artifacts = deps.extras?.artifacts;
    const live = deps.extras?.live;
    if (!artifacts || !live) throw new Error("files are not configured on this server");
    return { artifacts, live };
  };

  workspace.post(
    "/signature-requests/{requestId}/sign",
    {
      summary: "Sign a file an agent asked you to sign, with your drawn signature; the agent continues",
      params: RequestParams,
      body: objectBody({
        png: z.string().min(16).max(MAX_BASE64).openapi({ description: "The drawing: a PNG, base64." }),
        timeZone: z.string().max(64).optional().openapi({ description: "For the date written under it." }),
      }),
      responses: returns.ok(SignatureRequest),
    },
    async (c, { orgId, requestId }, viewerId) => {
      const { png, timeZone } = c.req.valid("json");
      const signed = await signRequest(
        { db, pubsub: adapters.pubsub, ...files() },
        {
          orgId,
          userId: viewerId,
          requestId,
          png: new Uint8Array(Buffer.from(png.replace(/^data:image\/png;base64,/, ""), "base64")),
          ip: requestIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES),
          timeZone: timeZone ?? null,
        },
      );
      return c.json(signed, 200);
    },
  );

  workspace.post(
    "/signature-requests/{requestId}/decline",
    {
      summary: "Don't sign now; the agent asks what should change",
      params: RequestParams,
      responses: returns.ok(SignatureRequest),
    },
    async (c, { orgId, requestId }, viewerId) => {
      const card = await declineSignature({ db, pubsub: adapters.pubsub }, { orgId, userId: viewerId, requestId });
      return c.json(card, 200);
    },
  );

  return app;
}
