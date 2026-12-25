import { approveDelivery, approvedDeliveries, deliveryApprovals, unapproveDelivery } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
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

/**
 * Approved versions of deliveries (docs/adr/doug-0195-delivery-kit.md): a file's approvals, approving or taking one
 * back, and a conversation's approved versions for "Baixar aprovados".
 */
export function deliveryApprovalRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));

  endpoints.get(
    "/organizations/{orgId}/artifacts/{artifactId}/approvals",
    {
      summary: "A file's approved versions",
      request: { params: OrgParams.extend({ artifactId: z.uuid() }) },
      responses: { 200: json(Approvals), ...errors },
    },
    async (c) => {
      const { orgId, artifactId } = c.req.valid("param");
      return c.json({ approvals: await deliveryApprovals(deps.db, c.get("user").id, orgId, artifactId) }, 200);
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
      return c.json({ approvals: await approveDelivery(deps.db, c.get("user").id, orgId, artifactId, version) }, 200);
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
      return c.json({ approvals: await unapproveDelivery(deps.db, c.get("user").id, orgId, artifactId, version) }, 200);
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
      return c.json(await approvedDeliveries(deps.db, c.get("user").id, orgId, channelId), 200);
    },
  );

  return app;
}
