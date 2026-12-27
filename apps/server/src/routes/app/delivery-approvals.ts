import { approveDelivery, approvedDeliveries, deliveryApprovals, unapproveDelivery } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createRouteCache, type RouteCacheInvalidator } from "../../http/w20-route-cache";
import { type AppDeps, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const tags = ["Artifacts"];

const Person = z.object({ id: z.string(), name: z.string() });

const Approval = z
  .object({
    version: z.number().int().positive(),
    approvedAt: z.string(),
    approvedBy: Person.nullable().openapi({ description: "Null once the person who approved has left." }),
  })
  .openapi("DeliveryApproval");

const Approvals = z.object({ approvals: z.array(Approval) });

const ApprovedDelivery = z
  .object({
    artifactId: z.uuid(),
    title: z.string(),
    kind: z.literal("file"),
    version: z.number().int().positive(),
    latest: z.number().int().positive().openapi({ description: "The file's newest version." }),
    fileName: z.string().nullable(),
    contentType: z.string().nullable(),
    size: z.number().int(),
    madeByAgent: z.boolean(),
    deliveredAt: z.string().openapi({ description: "When this version was delivered: the kit's order." }),
    approvedAt: z.string(),
    approvedBy: Person,
    note: z.string().nullable(),
  })
  .openapi("ApprovedDelivery");

const VersionParams = OrgParams.extend({ artifactId: z.uuid(), version: z.coerce.number().int().positive() });

const onArtifactEvent = (_topic: string, event: Record<string, unknown>, target: RouteCacheInvalidator) => {
  if (typeof event.type !== "string" || !event.type.startsWith("artifact.")) return;
  const artifact = event.artifact as { orgId?: unknown } | undefined;
  const orgId =
    typeof event.orgId === "string" ? event.orgId : typeof artifact?.orgId === "string" ? artifact.orgId : null;
  if (orgId) target.invalidateOrg(orgId);
  else target.clear();
};

/**
 * Approved versions of deliveries (docs/adr/doug-0195-delivery-kit.md): a file's approvals, approving or taking one
 * back, and a conversation's approved versions for "Baixar aprovados".
 */
export function deliveryApprovalRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const approvalsCache = createRouteCache<{ approvals: Awaited<ReturnType<typeof deliveryApprovals>> }>({
    prefix: "dapp",
    ttlMs: 15_000,
    max: 1024,
    pubsub: deps.adapters.pubsub,
    onPublish: onArtifactEvent,
  });
  const deliveriesCache = createRouteCache<Awaited<ReturnType<typeof approvedDeliveries>>>({
    prefix: "ddel",
    ttlMs: 15_000,
    max: 1024,
    pubsub: deps.adapters.pubsub,
    onPublish: onArtifactEvent,
  });

  endpoints.get(
    "/organizations/{orgId}/artifacts/{artifactId}/approvals",
    {
      summary: "A file's approved versions",
      request: { params: OrgParams.extend({ artifactId: z.uuid() }) },
      responses: { 200: json(Approvals), ...errors },
    },
    async (c) => {
      const { orgId, artifactId } = c.req.valid("param");
      const userId = c.get("user").id;
      return approvalsCache.respond(c, `${orgId}:${userId}:art:${artifactId}`, async () => ({
        approvals: await deliveryApprovals(deps.db, userId, orgId, artifactId),
      }));
    },
  );

  endpoints.put(
    "/organizations/{orgId}/artifacts/{artifactId}/approvals/{version}",
    {
      summary: "Approve a version of a file",
      description: "Anyone who opens the file. Approving one again keeps the first approval.",
      request: { params: VersionParams },
      responses: { 200: json(Approvals), ...errors },
    },
    async (c) => {
      const { orgId, artifactId, version } = c.req.valid("param");
      try {
        return c.json({ approvals: await approveDelivery(deps.db, c.get("user").id, orgId, artifactId, version) }, 200);
      } finally {
        approvalsCache.invalidateOrg(orgId);
        deliveriesCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/artifacts/{artifactId}/approvals/{version}",
    {
      summary: "Take back a version's approval",
      request: { params: VersionParams },
      responses: { 200: json(Approvals), ...errors },
    },
    async (c) => {
      const { orgId, artifactId, version } = c.req.valid("param");
      try {
        return c.json(
          { approvals: await unapproveDelivery(deps.db, c.get("user").id, orgId, artifactId, version) },
          200,
        );
      } finally {
        approvalsCache.invalidateOrg(orgId);
        deliveriesCache.invalidateOrg(orgId);
      }
    },
  );

  endpoints.get(
    "/organizations/{orgId}/channels/{channelId}/approved-deliveries",
    {
      summary: "A conversation's approved versions",
      description:
        "Only approved versions of the files that live in this conversation, in the order they were delivered. Only for someone who reads it.",
      request: { params: OrgParams.extend({ channelId: z.uuid() }) },
      responses: {
        200: json(z.object({ conversation: z.string().nullable(), items: z.array(ApprovedDelivery) })),
        ...errors,
      },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const userId = c.get("user").id;
      return deliveriesCache.respond(c, `${orgId}:${userId}:ch:${channelId}`, () =>
        approvedDeliveries(deps.db, userId, orgId, channelId),
      );
    },
  );

  return app;
}
