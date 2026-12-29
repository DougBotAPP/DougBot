import {
  createIntegrationApp,
  deleteIntegrationApp,
  INTEGRATION_LIMITS,
  listIntegrationApps,
  revokeIntegrationToken,
  rotateIntegrationToken,
  rotateWebhookSecret,
  updateIntegrationApp,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, body, described, OrgParams, organizationRoutes, returns, scalar } from "./context";

const App = z
  .object({
    id: scalar.text,
    name: scalar.text,
    color: scalar.text,
    channels: z.array(z.object({ channelId: scalar.text, canPost: scalar.boolean })),
    tokenHint: described.nullableText("The live token's last four characters; null: revoked."),
    tokenCreatedAt: scalar.nullableText,
    webhookUrl: scalar.nullableText,
    webhookLastAt: scalar.nullableText,
    webhookLastError: described.nullableText("`http_<status>`, `network` or `address_refused`."),
    createdByUserId: scalar.nullableText,
    createdAt: scalar.text,
    lastUsedAt: scalar.nullableText,
  })
  .openapi("IntegrationApp");

const Channels = z
  .array(z.object({ channelId: scalar.uuid, canPost: scalar.boolean }))
  .max(INTEGRATION_LIMITS.channelsPerApp);

const Fields = z.object({
  name: z.string().min(1).max(INTEGRATION_LIMITS.name),
  color: z.string().max(20).optional(),
  channels: Channels,
  webhookUrl: z.string().max(INTEGRATION_LIMITS.webhookUrl).nullable().optional(),
});

/** Shown once: the token (`agi_…`) and the webhook's signing secret (`whsec_…`) are never readable again. */
const Secrets = z.object({
  app: App,
  token: scalar.optionalText,
  webhookSecret: z.string().nullable().optional(),
});

/** Settings › Integrations (ADR 0251): who may `manage_connectors` makes, changes and revokes integration apps. */
export function integrationAppRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, ["Integration apps"]);
  const d = {
    db: deps.db,
    keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
    resolveHost: deps.extras?.resolveHost,
  };
  const AppParams = OrgParams.extend({ appId: scalar.uuid });

  workspace.get(
    "/integration-apps",
    {
      summary: "The workspace's integration apps",
      responses: returns.object({ apps: z.array(App) }),
    },
    async (c, { orgId }, actorId) => c.json({ apps: await listIntegrationApps(deps.db, actorId, orgId) }, 200),
  );
  workspace.post(
    "/integration-apps",
    {
      summary: "Connect an integration app: its token (and its webhook's secret) are shown once",
      body: body(Fields),
      responses: returns.created(Secrets, "OK"),
    },
    async (c, { orgId }, actorId) => c.json(await createIntegrationApp(d, actorId, orgId, c.req.valid("json")), 201),
  );
  workspace.patch(
    "/integration-apps/{appId}",
    {
      summary: "Change an app's name, color, channels or webhook (a new webhook's secret is shown once)",
      params: AppParams,
      body: body(Fields.partial()),
      responses: returns.ok(Secrets),
    },
    async (c, { orgId, appId }, actorId) =>
      c.json(await updateIntegrationApp(d, actorId, orgId, appId, c.req.valid("json")), 200),
  );
  workspace.post(
    "/integration-apps/{appId}/token",
    {
      summary: "A new token for the app (the old one stops at once), shown once",
      params: AppParams,
      responses: returns.ok(Secrets),
    },
    async (c, { orgId, appId }, actorId) => c.json(await rotateIntegrationToken(d, actorId, orgId, appId), 200),
  );
  workspace.delete(
    "/integration-apps/{appId}/token",
    {
      summary: "Revoke the app's token: it can't post or read until a new one is made",
      params: AppParams,
      responses: returns.object({ app: App }),
    },
    async (c, { orgId, appId }, actorId) =>
      c.json({ app: await revokeIntegrationToken(d, actorId, orgId, appId) }, 200),
  );
  workspace.post(
    "/integration-apps/{appId}/webhook-secret",
    {
      summary: "A new signing secret for the app's webhook, shown once",
      params: AppParams,
      responses: returns.ok(Secrets),
    },
    async (c, { orgId, appId }, actorId) => c.json(await rotateWebhookSecret(d, actorId, orgId, appId), 200),
  );
  workspace.delete(
    "/integration-apps/{appId}",
    {
      summary: "Remove an integration app (its messages stay)",
      params: AppParams,
      responses: returns.done,
    },
    async (c, { orgId, appId }, actorId) => {
      await deleteIntegrationApp(d, actorId, orgId, appId);
      return c.body(null, 204);
    },
  );
  return app;
}
