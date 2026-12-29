import {
  declineSecret,
  deliverSecret,
  getSecretRequest,
  listAgentSecrets,
  NotFoundError,
  removeAgentSecret,
  saveSecretRequestToVault,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, body, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";
import { SecretToVaultInput, VaultItem, vaultCall, vaultDepsOf } from "./vault";

const tags = ["Secrets"];

const Target = z
  .union([
    z.object({ kind: z.literal("env") }),
    z.object({ kind: z.literal("file"), path: scalar.text }),
    z.object({ kind: z.literal("site"), site: scalar.text }),
  ])
  .openapi({
    description:
      "Where it goes on the computer: an environment variable of the agent's commands, a file in its folder, or `site`: only the agent's browser types it, on that site, never its commands.",
  });

const SecretRequest = z
  .object({
    id: scalar.uuid,
    agentId: scalar.uuid,
    channelId: scalar.uuid,
    threadId: scalar.nullableUuid,
    messageId: scalar.nullableUuid,
    requestedForUserId: scalar.text,
    name: described.text("The agent's own name for it. People read `label`."),
    label: described.nullableText("What people read, in the agent's words; null: derive one."),
    purpose: scalar.text,
    target: Target,
    site: described.nullableText("For a browser password: the only site it may be typed on (https://host)."),
    machineId: scalar.nullableUuid,
    publicKey: described.nullableText(
      "The computer's key for this request (raw P-256, base64); null once it is closed.",
    ),
    status: z.enum(["pending", "delivered", "declined", "expired", "canceled"]),
    expiresAt: scalar.text,
    deliveredAt: scalar.nullableText,
    removed: scalar.boolean,
    withdrawn: z
      .literal(true)
      .optional()
      .openapi({ description: "The agent took it back (`withdraw_request`): it no longer needs it." }),
    endReason: z
      .enum(["run_stopped", "withdrawn", "person_left", "superseded", "computer_changed"])
      .nullable()
      .openapi({ description: "Why it closed with nobody answering; null when answered, expired or unknown." }),
    supersededBy: described.nullableUuid("The newer request that took its place."),
    replaces: described.boolean("The agent already held this name on this computer: a delivery replaces that value."),
    username: described.nullableText("For a site's password: the username the agent will type with it (ADR 0144)."),
    codeDigits: described.nullableInteger(
      "A verification code (ADR 0144): how many digits, one box each on the card. Never saved to the Vault. Null otherwise.",
    ),
    vaultSaved: described.optionalBoolean("Whether the value was saved to the Vault on delivery (ADR 0144)."),
  })
  .openapi("SecretRequest");

export const SecretBox = z
  .object({
    v: z.literal(1),
    epk: z.string().max(200),
    iv: z.string().max(40),
    ct: z.string().max(40_000),
  })
  .openapi("SecretBox", {
    description:
      "The value sealed in the browser to the request's public key (ECDH P-256, HKDF-SHA256, AES-256-GCM; ADR 0027). We relay it to the computer and keep nothing of it.",
  });

const AgentSecret = z
  .object({
    name: scalar.text,
    label: scalar.text,
    target: Target,
    machineId: scalar.nullableUuid,
    deliveredAt: scalar.text,
    deliveredByUserId: scalar.text,
  })
  .openapi("AgentSecret");

const RequestParams = OrgParams.extend({ requestId: scalar.uuid });
const AgentParams = OrgParams.extend({ agentId: scalar.uuid });

/**
 * Secrets agents ask people for (ADR 0027). Only the person asked sees and
 * answers a request; the value travels sealed to the agent's computer and is
 * never stored or shown again, unless that person saves it to the Vault
 * (ADR 0144), sealed there like every Vault value.
 */
export function secretRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const sandbox = () => {
    const s = deps.extras?.sandbox;
    if (!s) throw new NotFoundError("Agent computers are not available on this server");
    return s;
  };

  workspace.get(
    "/secret-requests/{requestId}",
    {
      summary: "A secret an agent asked you for",
      params: RequestParams,
      responses: returns.ok(SecretRequest),
    },
    async (c, { orgId, requestId }, userId) => c.json(await getSecretRequest(db, userId, orgId, requestId), 200),
  );

  workspace.post(
    "/secret-requests/{requestId}/deliver",
    {
      summary:
        "Send the sealed secret to the agent's computer and optionally save it to the Vault; the agent continues",
      params: RequestParams,
      body: objectBody({ box: SecretBox, vault: SecretToVaultInput.optional() }),
      responses: returns.ok(SecretRequest),
    },
    async (c, { orgId, requestId }, userId) => {
      const { box, vault } = c.req.valid("json");
      const view = await deliverSecret(
        { ...sandbox(), pubsub: adapters.pubsub, vault: vaultDepsOf(deps) },
        userId,
        orgId,
        requestId,
        box,
        vault ? { vault } : undefined,
      );
      deps.wakeWorkers?.();
      return c.json(view, 200);
    },
  );

  workspace.post(
    "/secret-requests/{requestId}/decline",
    {
      summary: "Decline an agent's secret request; the agent continues without it",
      params: RequestParams,
      responses: returns.ok(SecretRequest),
    },
    async (c, { orgId, requestId }, userId) => {
      const view = await declineSecret(
        { db, pubsub: adapters.pubsub, sandbox: deps.extras?.sandbox ?? null },
        userId,
        orgId,
        requestId,
      );
      deps.wakeWorkers?.();
      return c.json(view, 200);
    },
  );

  workspace.post(
    "/secret-requests/{requestId}/vault",
    {
      summary: "Save to the Vault what you just sent: a site's password as a login, a variable as a key",
      description:
        "Only the person the request was for (403), once it is delivered (409 `vault.request_not_delivered`). A file or a verification code is never saved (400 `vault.request_not_savable`). A team item takes `manage_credentials` (403 `vault.team_needs_permission`). Recorded in the audit log, never with the value (ADR 0144).",
      params: RequestParams,
      body: body(SecretToVaultInput),
      responses: returns.ok(VaultItem),
    },
    async (c, { orgId, requestId }, userId) => {
      const input = c.req.valid("json");
      const item = await vaultCall(saveSecretRequestToVault(vaultDepsOf(deps), userId, orgId, requestId, input));
      return c.json(item, 200);
    },
  );

  workspace.get(
    "/agents/{agentId}/secrets",
    {
      summary: "Secrets on the agent's computers (names only; the agent's owner or an admin)",
      params: AgentParams,
      responses: returns.object({ secrets: z.array(AgentSecret) }),
    },
    async (c, { orgId, agentId }, userId) =>
      c.json({ secrets: await listAgentSecrets(db, userId, orgId, agentId) }, 200),
  );

  workspace.delete(
    "/agents/{agentId}/secrets/{name}",
    {
      summary: "Remove a secret from the agent's computer (and the file holding it)",
      params: AgentParams.extend({ name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/) }),
      query: z.object({ machineId: scalar.optionalUuid }),
      responses: returns.done,
    },
    async (c, { orgId, agentId, name }, userId) => {
      const { machineId } = c.req.valid("query");
      await removeAgentSecret(sandbox(), userId, orgId, agentId, name, machineId ?? null);
      return c.body(null, 204);
    },
  );

  return app;
}
