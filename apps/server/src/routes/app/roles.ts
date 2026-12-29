import {
  COMPUTER_STEPS,
  createRole,
  deleteRole,
  listRoles,
  PERMISSION_ROWS,
  ROLE_NAME_MAX,
  reorderRoles,
  roleMailLoss,
  setMemberRoles,
  setRowHolders,
  updateRole,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  described,
  OrgParams,
  objectBody,
  organizationRoutes,
  pathUuid,
  returns,
  scalar,
} from "./context";

const tags = ["Roles"];

const OrgRole = z
  .object({
    id: scalar.uuid,
    kind: z.enum(["custom", "everyone"]).openapi({
      description: "`everyone`: the base every member holds (the apps call it Todos / Everyone); always last.",
    }),
    name: scalar.text,
    icon: scalar.text,
    color: scalar.text,
    position: described.integer("Order, 0 the highest."),
    permissions: z.array(scalar.text).openapi({ description: "Its keys; `administrator` grants every other one." }),
    mentionable: scalar.boolean,
    hoist: described.boolean("Its people are listed apart."),
    people: scalar.integer,
    editable: described.boolean("Whether you may change it: you manage roles and it is below your own."),
    givable: described.boolean(
      "Whether you may give it to people (invitations, requests, a person's roles): it is below your own and you hold every key it has.",
    ),
    channelIds: z.array(scalar.uuid).openapi({
      description:
        "The channels it opens that you see: those limited to it (ADR 0125); for `everyone`, every public channel. Archived ones aside.",
    }),
    hiddenChannels: described.integer("Channels limited to it that you don't see: counted, never named."),
    agentIds: z.array(scalar.uuid).openapi({
      description:
        "For `everyone`, every agent, since each answers the whole team; empty for any other role. The right hand and archived agents aside.",
    }),
  })
  .openapi("OrgRole");

const PermissionArea = z
  .object({
    id: scalar.text,
    use: z.array(scalar.text).openapi({ description: 'The keys of the area\'s "use" level.' }),
    keys: z.array(scalar.text).openapi({ description: 'Every key of the area: its "manage" level.' }),
  })
  .openapi("PermissionArea");

const RoleInput = z.object({
  name: z.string().min(1).max(ROLE_NAME_MAX),
  icon: z.string().max(40).optional(),
  color: z.string().max(40).optional(),
  permissions: z.array(z.string().max(60)).max(60).optional(),
  mentionable: scalar.optionalBoolean,
  hoist: scalar.optionalBoolean,
});

const RoleParams = OrgParams.extend({ roleId: pathUuid("roleId") });
const RowParams = OrgParams.extend({
  row: z
    .enum(PERMISSION_ROWS as [string, ...string[]])
    .openapi({ param: { name: "row", in: "path" }, description: "A key, or `computers` for the four computer keys." }),
});
const Level = z.number().int().min(0).max(COMPUTER_STEPS.length);

const RolesPayload = z.object({
  roles: z.array(OrgRole),
  areas: z.array(PermissionArea),
  colors: z.array(scalar.text),
  icons: z.array(scalar.text),
});

const RoleMailLoss = z.object({
  agentId: scalar.uuid,
  agentName: scalar.text,
  accountId: scalar.uuid,
  address: scalar.text,
  ownerUserId: scalar.nullableText,
  ownerName: scalar.nullableText,
});
const MemberParams = OrgParams.extend({ userId: z.string().openapi({ param: { name: "userId", in: "path" } }) });

/**
 * A workspace's roles (ADR 0085): read by every member, changed by who may manage roles (and only the ones below
 * their own), given to people by who may manage people.
 */
export function roleRoutes(deps: AppDeps) {
  const { db } = deps;
  const pubsub = deps.adapters.pubsub;
  const { app, workspace } = organizationRoutes(deps, tags);

  const rolesPayload = async (userId: string, orgId: string) => {
    const { roles, areas, colors, icons } = await listRoles(db, userId, orgId);
    return {
      roles,
      areas: areas.map((a) => ({ id: a.id, use: [...a.use], keys: [...a.keys] })),
      colors: [...colors],
      icons: [...icons],
    };
  };

  workspace.get(
    "/roles",
    {
      summary: "The workspace's roles, top first, and the permission areas",
      responses: returns.ok(RolesPayload),
    },
    async (c, { orgId }, userId) => c.json(await rolesPayload(userId, orgId), 200),
  );

  workspace.post(
    "/roles",
    {
      summary: "Create a role (at the bottom, above everyone)",
      description:
        "Needs `manage_roles`; you can only give keys you hold yourself. `copyFrom` (Duplicar): a role below yours whose keys you hold; what the body leaves out comes from it, and the new role joins its channels and agents (nobody holds it yet).",
      body: body(
        RoleInput.extend({
          copyFrom: described.optionalUuid("The role to copy, with its channels and agents."),
        }),
      ),
      responses: returns.created(z.object({ id: scalar.uuid })),
    },
    async (c, { orgId }, userId) => {
      const role = await createRole(db, userId, orgId, c.req.valid("json"), {
        pubsub,
      });
      return c.json({ id: role.id }, 201);
    },
  );

  workspace.patch(
    "/roles/{roleId}",
    {
      summary: "Change a role below yours",
      description: "`everyone` keeps its name, icon and switches: only its keys and color change.",
      params: RoleParams,
      body: body(RoleInput.partial()),
      responses: returns.done,
    },
    async (c, { orgId, roleId }, userId) => {
      await updateRole(db, userId, orgId, roleId, c.req.valid("json"), { pubsub });
      return c.body(null, 204);
    },
  );

  workspace.delete(
    "/roles/{roleId}",
    {
      summary: "Delete a role below yours",
      description: "Whoever held it keeps their other roles. `everyone` can't be deleted.",
      params: RoleParams,
      responses: returns.done,
    },
    async (c, { orgId, roleId }, userId) => {
      await deleteRole(db, userId, orgId, roleId, { pubsub });
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/roles/order",
    {
      summary: "Put the roles in this order, top first",
      description: "Every role but `everyone`, once. Roles at or above your own stay where they are.",
      body: objectBody({ ids: z.array(scalar.uuid).max(200) }),
      responses: returns.done,
    },
    async (c, { orgId }, userId) => {
      await reorderRoles(db, userId, orgId, c.req.valid("json").ids, { pubsub });
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/members/{userId}/roles",
    {
      summary: "Set a person's roles",
      description:
        "Needs `manage_members`. You only touch people below you (yourself aside) and roles below your own; an owner's roles only owners change.",
      params: MemberParams,
      // The right hand's people card it was applied from, for the audit's "via" (ADR 0137 §4).
      query: z.object({ via: scalar.optionalUuid }),
      body: objectBody({
        roleIds: z.array(scalar.uuid).max(100),
        mailLossSeen: z.array(scalar.uuid).max(500).optional().openapi({
          description:
            "The mailboxes the person agreed agents lose (`roles/{roleId}/members/preview`). If one would lose another (given since), 409 `agent.mail_loss_changed` and nothing changes: ask again.",
        }),
      }),
      responses: returns.object({ roleIds: z.array(scalar.text) }),
    },
    async (c, { orgId, userId }, viewerId) => {
      const { roleIds, mailLossSeen } = c.req.valid("json");
      const saved = await setMemberRoles(db, viewerId, orgId, userId, roleIds, {
        pubsub,
        via: c.req.valid("query").via,
        mailLossSeen,
      });
      return c.json({ roleIds: saved }, 200);
    },
  );

  workspace.post(
    "/roles/{roleId}/members/preview",
    {
      summary: "The mailboxes agents would lose if these people got the role, taking nothing",
      description:
        "Giving a role lets its people talk to the agents limited to it, which takes the mailboxes other people gave those agents (only a mailbox's owner gives an agent access to it, ADR 0038): the apps ask here first and name whose mail goes. Empty when nobody new reaches an agent that holds someone else's mailbox. For who may give the role (`manage_members`).",
      params: RoleParams,
      body: objectBody({ userIds: z.array(z.string().max(200)).min(1).max(100) }),
      responses: returns.object({ mailboxes: z.array(RoleMailLoss) }),
    },
    async (c, { orgId, roleId }, userId) => {
      const mailboxes = await roleMailLoss(db, userId, orgId, roleId, c.req.valid("json").userIds);
      return c.json({ mailboxes }, 200);
    },
  );

  workspace.put(
    "/permissions/{row}",
    {
      summary: "Set who holds one permission: everyone and the roles in one call",
      description:
        "\"Quem pode…\" (ADR 0085, addendum of 2026-11-13). `everyone` is the base role's level, each listed role gets its level, and every other role you may change goes to 0 on this row. A level is 0 or 1, or the step of the agents' computers (`computers`: 0 none, 1 their own agents' browser, 2 their own agents' computer, 3 any agent's browser, 4 any agent's computer). Roles above yours never change (listing one at another level is 403 `role.above_you`), nor do roles with `administrator`. Needs `manage_roles`; you only add or take keys you hold (`role.grant_forbidden`). Answers with the roles as `GET …/roles` does.",
      params: RowParams,
      body: objectBody({
        everyone: Level,
        roles: z.array(z.object({ id: scalar.uuid, level: Level })).max(200),
      }),
      responses: returns.ok(RolesPayload),
    },
    async (c, { orgId, row }, userId) => {
      await setRowHolders(db, userId, orgId, row, c.req.valid("json"), { pubsub });
      return c.json(await rolesPayload(userId, orgId), 200);
    },
  );

  return app;
}
