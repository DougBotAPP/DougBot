import { approveDelivery, approvedDeliveries, deliveryApprovals, unapproveDelivery } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, OrgParams, organizationRoutes, returns, scalar } from "./context";

const tags = ["Artifacts"];

const Person = z.object({ id: scalar.text, name: scalar.text });

const Approval = z
  .object({
    version: z.number().int().positive(),
    approvedAt: scalar.text,
    approvedBy: Person.nullable().openapi({ description: "Null once the person who approved has left." }),
  })
  .openapi("DeliveryApproval");

const Approvals = z.object({ approvals: z.array(Approval) });

const ApprovedDelivery = z
  .object({
    artifactId: scalar.uuid,
    title: scalar.text,
    kind: z.literal("file"),
    version: z.number().int().positive(),
    latest: z.number().int().positive().openapi({ description: "The file's newest version." }),
    fileName: scalar.nullableText,
    contentType: scalar.nullableText,
    size: scalar.integer,
    madeByAgent: scalar.boolean,
    deliveredAt: described.text("When this version was delivered: the kit's order."),
    approvedAt: scalar.text,
    approvedBy: Person,
    note: scalar.nullableText,
  })
  .openapi("ApprovedDelivery");

const VersionParams = OrgParams.extend({ artifactId: scalar.uuid, version: z.coerce.number().int().positive() });

/**
 * Approved versions of deliveries (docs/adr/doug-0195-delivery-kit.md): a file's approvals, approving or taking one
 * back, and a conversation's approved versions for "Baixar aprovados".
 */
export function deliveryApprovalRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/artifacts/{artifactId}/approvals",
    {
      summary: "A file's approved versions",
      params: OrgParams.extend({ artifactId: scalar.uuid }),
      responses: returns.ok(Approvals),
    },
    async (c, { orgId, artifactId }, userId) =>
      c.json({ approvals: await deliveryApprovals(deps.db, userId, orgId, artifactId) }, 200),
  );

  workspace.put(
    "/artifacts/{artifactId}/approvals/{version}",
    {
      summary: "Approve a version of a file",
      description: "Anyone who opens the file. Approving one again keeps the first approval.",
      params: VersionParams,
      responses: returns.ok(Approvals),
    },
    async (c, { orgId, artifactId, version }, userId) =>
      c.json({ approvals: await approveDelivery(deps.db, userId, orgId, artifactId, version) }, 200),
  );

  workspace.delete(
    "/artifacts/{artifactId}/approvals/{version}",
    {
      summary: "Take back a version's approval",
      params: VersionParams,
      responses: returns.ok(Approvals),
    },
    async (c, { orgId, artifactId, version }, userId) =>
      c.json({ approvals: await unapproveDelivery(deps.db, userId, orgId, artifactId, version) }, 200),
  );

  workspace.get(
    "/channels/{channelId}/approved-deliveries",
    {
      summary: "A conversation's approved versions",
      description:
        "Only approved versions of the files that live in this conversation, in the order they were delivered. Only for someone who reads it.",
      params: OrgParams.extend({ channelId: scalar.uuid }),
      responses: returns.object({ conversation: scalar.nullableText, items: z.array(ApprovedDelivery) }),
    },
    async (c, { orgId, channelId }, userId) => c.json(await approvedDeliveries(deps.db, userId, orgId, channelId), 200),
  );

  return app;
}
