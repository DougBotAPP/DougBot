import {
  browserProfileView,
  createBrowserProfile,
  deleteBrowserProfile,
  endProfileControl,
  listBrowserProfiles,
  openProfilePage,
  renameBrowserProfile,
  requestBrowserProfile,
  setAgentBrowserProfile,
  setBrowserProfileAgents,
  startProfileControl,
  ValidationError,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { PageTarget, pageTarget } from "./browser";
import { type AppDeps, body, errors, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Browser profiles"];

const Holder = z.union([
  z.object({ type: z.literal("agent"), agentId: scalar.uuid, since: scalar.text }),
  z.object({ type: z.literal("person"), userId: scalar.text, since: scalar.text }),
]);

export const BrowserProfile = z
  .object({
    id: scalar.uuid,
    machineId: scalar.uuid,
    name: scalar.text,
    createdAt: scalar.text,
    agentIds: z.array(scalar.uuid).openapi({ description: "The agents that may use it, oldest grant first." }),
    holder: Holder.nullable().openapi({
      description: "Who has the turn now (an agent's run or a person); null: free.",
    }),
    lastUsedAt: scalar.nullableText,
  })
  .openapi("BrowserProfile");

const ProfileParams = OrgParams.extend({ profileId: scalar.uuid });
const AgentParams = OrgParams.extend({ agentId: scalar.uuid });

/**
 * Browser profiles (ADR 0110): named, shared logins on one computer that the agents granted them use, one at a
 * time. Anyone in the workspace sees the list; creating, granting and deleting take `manage_connectors`; logging in
 * ("Fazer login", a person's control on the live view `profile:<id>`) also takes `control_browsers`. An agent's
 * owner chooses its default among the profiles it has and can ask for another, never grant one.
 */
export function browserProfileRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const hub = deps.extras?.sandbox?.machines?.hub;
  const control = { db, hub, pubsub: adapters.pubsub };
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/browser-profiles",
    {
      summary: "The workspace's browser profiles (names and who may use them)",
      query: z.object({ machineId: scalar.optionalUuid }),
      responses: returns.object({ profiles: z.array(BrowserProfile) }),
    },
    async (c, { orgId }, userId) => {
      const { machineId } = c.req.valid("query");
      const profiles = await listBrowserProfiles(db, userId, orgId, machineId ? { machineId } : {});
      return c.json({ profiles }, 200);
    },
  );

  workspace.post(
    "/browser-profiles",
    {
      summary: "Create a browser profile on a computer, for the chosen agents",
      description:
        "`manage_connectors`, and only agents the person may edit. 409 `browser_profile.name_taken`; 400 `browser_profile.machine` when the computer's runner is too old. Every call about a system-mode computer, or a profile on one, is refused with 400 `browser_profile.system_mode` (the apps never show profiles there).",
      body: objectBody({
        machineId: scalar.uuid,
        name: z.string().min(1).max(60),
        agentIds: z.array(scalar.uuid).max(500).optional(),
      }),
      responses: returns.ok(BrowserProfile),
    },
    async (c, { orgId }, userId) =>
      c.json(await createBrowserProfile({ db, hub }, userId, orgId, c.req.valid("json")), 200),
  );

  workspace.patch(
    "/browser-profiles/{profileId}",
    {
      summary: "Rename a profile, or change who may use it",
      params: ProfileParams,
      body: objectBody({
        name: z.string().min(1).max(60).optional(),
        agentIds: z.array(scalar.uuid).max(500).optional(),
      }),
      responses: returns.ok(BrowserProfile),
    },
    async (c, { orgId, profileId }, userId) => {
      const { name, agentIds } = c.req.valid("json");

      if (name === undefined && !agentIds) throw new ValidationError("Give a name or the agents");
      let view = name !== undefined ? await renameBrowserProfile(db, userId, orgId, profileId, name) : null;
      if (agentIds) view = await setBrowserProfileAgents(db, userId, orgId, profileId, agentIds);
      return c.json(view ?? (await browserProfileView(db, orgId, profileId)), 200);
    },
  );

  workspace.delete(
    "/browser-profiles/{profileId}",
    {
      summary: "Delete a profile: its logins leave the computer and its agents lose it",
      params: ProfileParams,
      responses: { 204: { description: "Deleted" }, ...errors },
    },
    async (c, { orgId, profileId }, userId) => {
      await deleteBrowserProfile({ db, hub }, userId, orgId, profileId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/browser-profiles/{profileId}/takeover",
    {
      summary: "Fazer login: take control of the profile (agents wait) and open its live view",
      description:
        '`manage_connectors` with `control_browsers`. The live view is `browser.watch` with `agentId: "profile:<id>"` on `/api/ws`. 409 `browser_profile.busy` while another person has it.',
      params: ProfileParams,
      responses: returns.ok(BrowserProfile),
    },
    async (c, { orgId, profileId }, userId) =>
      c.json(await startProfileControl(control, userId, orgId, profileId), 200),
  );

  workspace.post(
    "/browser-profiles/{profileId}/handback",
    {
      summary: "Devolver: the person's control of the profile ends",
      params: ProfileParams,
      responses: returns.ok(BrowserProfile),
    },
    async (c, { orgId, profileId }, userId) => c.json(await endProfileControl(control, userId, orgId, profileId), 200),
  );

  workspace.post(
    "/browser-profiles/{profileId}/open",
    {
      summary: "Open a site in the profile (the person in control), or go back, forward or reload (`go`)",
      params: ProfileParams,
      body: body(PageTarget),
      responses: { 204: { description: "Opened" }, ...errors },
    },
    async (c, { orgId, profileId }, userId) => {
      await openProfilePage(control, userId, orgId, profileId, pageTarget(c.req.valid("json")));
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/agents/{agentId}/browser-profile",
    {
      summary: "The agent's default browser: a profile it may use, or null for its own",
      params: AgentParams,
      body: objectBody({ profileId: scalar.nullableUuid }),
      responses: { 204: { description: "Saved" }, ...errors },
    },
    async (c, { orgId, agentId }, userId) => {
      await setAgentBrowserProfile(db, userId, orgId, agentId, c.req.valid("json").profileId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/agents/{agentId}/browser-profile/request",
    {
      summary: "Pedir mais um perfil: ask the people who grant profiles to give this agent one",
      params: AgentParams,
      responses: { 204: { description: "Asked" }, ...errors },
    },
    async (c, { orgId, agentId }, userId) => {
      await requestBrowserProfile({ db, pubsub: adapters.pubsub }, userId, orgId, agentId);
      return c.body(null, 204);
    },
  );

  return app;
}
