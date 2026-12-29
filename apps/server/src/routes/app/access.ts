import {
  accessMatrix,
  getAgentAccess,
  getAgentMergeRepositories,
  getAgentRepositories,
  isRightHandId,
  MAX_AGENT_REPOSITORIES,
  publishMachineAgentsChanged,
  setAgentAccess,
  setAgentMergeRepositories,
  setAgentRepositories,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { OthersQuery } from "./connectors-custom";
import { type AppDeps, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Agents"];
const State = z.enum(["granted", "inherited", "denied", "off"]);
const Tool = z.object({
  name: scalar.text,
  label: described.text("Human name in English; the app translates built-ins by tool name."),
  description: scalar.text,
  connectionId: scalar.nullableUuid,
  scope: scalar.text,
  sensitive: scalar.boolean,
  readOnly: described.boolean("Only reads: built-in :read scopes, MCP readOnlyHint or classified read."),
  state: State,
});
const Scope = z.object({ scope: scalar.text, label: scalar.text, state: State, tools: z.array(Tool) });
const AccessTree = z
  .object({
    version: described.text(
      "What the agent held when this was read: send it back with the save that was made from it.",
    ),
    all: scalar.boolean,
    builtins: z.array(Scope),
    connectors: z.array(
      z.object({
        connectionId: scalar.uuid,
        connector: scalar.text,
        label: scalar.text,
        custom: scalar.boolean,
        state: State,
        scopes: z.array(Scope),
        ownerUserId: described.nullableText(
          "A personal connection's person; null: the team's. Someone else's comes only with `others=1`, while the agent holds some of it, with no scopes or tools: who may change the agent turns it off with `connectors[id]: false`.",
        ),
      }),
    ),
  })
  .openapi("AgentAccess");
const ToolRef = z.object({ connectionId: scalar.nullableUuid, name: z.string().max(64) });

/**
 * What tools each agent may use: all, per connector (and its future tools),
 * per scope, per tool, with per-tool denies. Sensitive tools always ask a
 * person, whatever the grant.
 */
export function accessRoutes(deps: AppDeps) {
  const { db } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const AgentParams = OrgParams.extend({ agentId: scalar.uuid });

  workspace.get(
    "/agents/{agentId}/access",
    {
      summary: "Effective access as a tree: built-ins, then connectors, scopes and tools",
      params: AgentParams,
      query: OthersQuery,
      responses: returns.ok(AccessTree),
    },
    async (c, { orgId, agentId }, userId) => {
      const others = c.req.valid("query").others === "1";
      return c.json(await getAgentAccess(db, userId, orgId, agentId, { others }), 200);
    },
  );

  workspace.put(
    "/agents/{agentId}/access",
    {
      summary: "Replace an agent's access (admins; its owner may only narrow it); every change is audited",
      description:
        "Someone else's personal connection keeps what the agent holds of it unless `connectors[id]` is `false` (taken off); only its person gives it. A person's own personal connection is theirs to give, on an agent they may change. The answer's tree has others' personal connections only with `others=1`.",
      params: AgentParams,
      query: OthersQuery,
      body: objectBody({
        all: scalar.boolean,
        connectors: z.record(scalar.uuid, scalar.boolean),
        scopes: z.array(z.object({ connectionId: scalar.nullableUuid, scope: scalar.text })).max(500),
        tools: z.object({ allow: z.array(ToolRef).max(500), deny: z.array(ToolRef).max(500) }),
        version: z.string().max(128).optional().openapi({
          description: "The tree's `version`: 409 `version_conflict`, saving nothing, when the access changed since.",
        }),
      }),
      responses: returns.ok(AccessTree),
    },
    async (c, { orgId, agentId }, userId) => {
      const tree = await setAgentAccess(db, userId, orgId, agentId, c.req.valid("json"), {
        others: c.req.valid("query").others === "1",
      });
      // The right hand's shared seat goes with its last computer grant: the workspace's computer hears it now.
      if (await isRightHandId(db, orgId, agentId)) await publishMachineAgentsChanged(deps.adapters.pubsub, orgId);
      return c.json(tree, 200);
    },
  );

  const Repositories = z
    .object({
      repositories: z.array(scalar.text).openapi({
        description:
          "owner/name or owner/* (a whole account), in order: the first is where the agent starts. Empty = every repository.",
      }),
    })
    .openapi("AgentRepositories");

  workspace.get(
    "/agents/{agentId}/repositories",
    {
      summary: "The GitHub repositories the agent may use, in order (empty = every repository)",
      params: AgentParams,
      responses: returns.ok(Repositories),
    },
    async (c, { orgId, agentId }, userId) =>
      c.json({ repositories: await getAgentRepositories(db, userId, orgId, agentId) }, 200),
  );

  workspace.put(
    "/agents/{agentId}/repositories",
    {
      summary: "Replace the agent's GitHub repositories (admins; its owner may only narrow them); audited",
      params: AgentParams,
      body: objectBody({ repositories: z.array(z.string().max(220)).max(MAX_AGENT_REPOSITORIES) }),
      responses: returns.ok(Repositories),
    },
    async (c, { orgId, agentId }, userId) => {
      const repositories = await setAgentRepositories(db, userId, orgId, agentId, c.req.valid("json").repositories);
      return c.json({ repositories }, 200);
    },
  );

  const MergeRepositories = z
    .object({
      repositories: z.array(scalar.text).openapi({
        description:
          "owner/name, never a whole account: where it merges with no approval card, each merge audited and with a receipt.",
      }),
    })
    .openapi("AgentMergeRepositories");

  workspace.get(
    "/agents/{agentId}/merge-repositories",
    {
      summary: "Where the agent merges without asking (Pode fazer merge sem perguntar)",
      params: AgentParams,
      responses: returns.ok(MergeRepositories),
    },
    async (c, { orgId, agentId }, userId) =>
      c.json({ repositories: await getAgentMergeRepositories(db, userId, orgId, agentId) }, 200),
  );

  workspace.put(
    "/agents/{agentId}/merge-repositories",
    {
      summary: "Replace where the agent merges without asking (its owner or an admin); audited",
      params: AgentParams,
      body: objectBody({ repositories: z.array(z.string().max(220)).max(MAX_AGENT_REPOSITORIES) }),
      responses: returns.ok(MergeRepositories),
    },
    async (c, { orgId, agentId }, userId) => {
      const repositories = await setAgentMergeRepositories(
        db,
        userId,
        orgId,
        agentId,
        c.req.valid("json").repositories,
      );
      return c.json({ repositories }, 200);
    },
  );

  workspace.get(
    "/access-matrix",
    {
      summary: "Agents × tools with the effective state (admins)",
      responses: returns.object({
        agents: z.array(z.object({ id: scalar.uuid, name: scalar.text, handle: scalar.text })),
        tools: z.array(Tool.omit({ state: true }).extend({ group: scalar.text, key: scalar.text })),
        cells: z.record(scalar.text, z.record(scalar.text, State)),
      }),
    },
    async (c, { orgId }, userId) => c.json(await accessMatrix(db, userId, orgId), 200),
  );

  return app;
}
