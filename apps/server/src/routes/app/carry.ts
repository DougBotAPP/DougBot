import { connectorOAuthApps } from "@dougbot/config";
import {
  agentTwinView,
  CARRY_LIMITS,
  type CarryDeps,
  carryOver,
  carrySources,
  composioConnectorsOf,
  connectOverHttp,
  type EndpointNet,
  getSeparateOperation,
  joinTwin,
  KEPT_NAMES_MAX,
  leaveTwin,
  setSeparateOperation,
  withComposio,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { endpointNet } from "./agents";
import {
  type AppDeps,
  createAppRouter,
  described,
  OrgParams,
  objectBody,
  requireSession,
  returns,
  scalar,
  workspaceRoutes,
} from "./context";

const tags = ["Connectors"];

const SourceConnection = z.object({
  id: scalar.uuid,
  connector: scalar.text,
  label: scalar.text,
  serverUrl: scalar.text,
  authType: scalar.text,
  accountLabel: scalar.nullableText,
  icon: scalar.nullableText,
  blocked: z.enum(["github_app", "needs_reconnect"]).nullable().openapi({
    description:
      "Why it can't be brought: GitHub through the app alone (an installation belongs to one workspace), or a sign-in that stopped working.",
  }),
  here: described.boolean("This workspace already has it."),
  personal: described.boolean("The person's own connection there: it comes as their own here, never the team's."),
});

const SourceAgent = z.object({
  id: scalar.uuid,
  name: scalar.text,
  handle: scalar.text,
  role: scalar.text,
  appearance: z.object({ color: scalar.text, eyes: scalar.text, accessory: scalar.text }).nullable(),
  skills: z.array(scalar.text),
  connectionIds: z.array(scalar.uuid).openapi({ description: "Its connections that come with it." }),
  here: described.boolean("This workspace has an agent with its handle."),
});

const SourceKey = z.object({
  id: scalar.uuid,
  provider: scalar.text,
  label: scalar.text,
  hint: described.text("The key's last characters, as its workspace shows them. Never the key."),
  here: described.boolean("This workspace has a live key of this provider with the same ending."),
});

const Source = z
  .object({
    id: scalar.uuid,
    name: scalar.text,
    logo: scalar.nullableText,
    connections: z.array(SourceConnection),
    agents: z.array(SourceAgent),
    keys: z.array(SourceKey).openapi({ description: "AI provider keys, for who manages keys in both workspaces." }),
  })
  .openapi("CarrySource");

const Result = z
  .object({
    connections: z.array(
      z.object({ sourceId: scalar.uuid, id: scalar.uuid, label: scalar.text, outcome: z.enum(["brought", "here"]) }),
    ),
    agents: z.array(z.object({ sourceId: scalar.uuid, id: scalar.uuid, name: scalar.text, handle: scalar.text })),
    keys: z.array(
      z.object({ sourceId: scalar.uuid, id: scalar.uuid, label: scalar.text, outcome: z.enum(["brought", "here"]) }),
    ),
    skills: scalar.integer,
    skipped: z.array(
      z.object({
        kind: z.enum(["connection", "agent", "skill", "key"]),
        id: scalar.text,
        label: scalar.text,
        reason: scalar.text,
      }),
    ),
  })
  .openapi("CarryResult");

/**
 * Bringing connections and agents from the person's other workspaces (ADR 9002): what they can bring, and bringing
 * it. Secrets never leave the server: a copy is sealed again for the workspace it goes to.
 */
/**
 * What bringing things from another workspace needs: the routes' and the workers', which bring a connection or a skill
 * a copy of an agent needs in its workspace (ADR doug-0013).
 */
export function carryDepsOf(input: {
  db: AppDeps["db"];
  config: AppDeps["config"];
  adapters: AppDeps["adapters"];
  blobs?: NonNullable<NonNullable<AppDeps["extras"]>["artifacts"]>["blobs"];
  http?: typeof fetch;
  resolveHost?: NonNullable<AppDeps["extras"]>["resolveHost"];
  mcpConnect?: NonNullable<AppDeps["extras"]>["mcpConnect"];
  net?: EndpointNet;
}): CarryDeps {
  const { db, config, adapters } = input;
  const composio = composioConnectorsOf(adapters.mail);
  return {
    connectors: {
      db,
      keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
      oauthApps: connectorOAuthApps(config),
      publicUrl: config.PUBLIC_URL,
      http: input.http,
      resolveHost: input.resolveHost,
      connect: withComposio(input.mcpConnect ?? connectOverHttp, composio),
      composio,
    },
    skills: () => {
      if (!input.blobs) throw new Error("storage is not configured on this server");
      return { db, blobs: input.blobs, pubsub: adapters.pubsub };
    },
    credentials: { keyWrapper: adapters.keyWrapper, fetch: input.http, net: input.net },
    pubsub: adapters.pubsub,
  };
}

export function carryRoutes(deps: AppDeps) {
  const { db, config, adapters } = deps;
  const app = createAppRouter(deps);
  const agentEndpoints = workspaceRoutes(app, ["Agents"]);
  const endpoints = workspaceRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const carry = carryDepsOf({
    db,
    config,
    adapters,
    blobs: deps.extras?.artifacts?.blobs,
    http: deps.extras?.http,
    resolveHost: deps.extras?.resolveHost,
    mcpConnect: deps.extras?.mcpConnect,
    net: endpointNet(deps),
  });

  endpoints.get(
    "/carry",
    {
      summary: "What you can bring here from your other workspaces",
      description:
        "Your other workspaces that have something to bring: the connections you made there (every one where you are the owner) while you still manage connectors there, and the agents you manage or own, each with its skills and the connections that come with it. No secrets. For who manages connectors or creates agents here.",
      responses: returns.object({ sources: z.array(Source) }),
    },
    async (c, { orgId }, actorId) => c.json({ sources: await carrySources(db, actorId, orgId) }, 200),
  );

  endpoints.post(
    "/carry",
    {
      summary: "Bring connections and agents from your other workspaces",
      description:
        "A key gets a copy of its own here. An OAuth sign-in becomes one sign-in the two workspaces share: renewed once, for both, and disconnecting one leaves the other working. A connection is every agent's here, like any new one. An agent comes as its profile, its skills and its access to its connections, which come with it; never its conversations, model key, computer or routines. From then on it is one agent in both workspaces: what trains one copy (profile, memory, skills, access) reaches the other (`/agents/{agentId}/twins`); one of its handle already here is joined the same way. What can't come is in `skipped` with why (`not_yours`, `github_app`, `needs_reconnect`, `here`, `gone`, `connector.busy`); the rest still comes. Connections need `manage_connectors` here; agents `manage_agents` and `create_agents`.",
      body: objectBody({
        connectionIds: z.array(scalar.uuid).max(CARRY_LIMITS.connections).optional(),
        agentIds: z.array(scalar.uuid).max(CARRY_LIMITS.agents).optional(),
        credentialIds: z.array(scalar.uuid).max(CARRY_LIMITS.keys).optional(),
      }),
      responses: returns.ok(Result),
    },
    async (c, { orgId }, actorId) => c.json(await carryOver(carry, actorId, orgId, c.req.valid("json")), 200),
  );

  const Copy = z
    .object({ agentId: scalar.uuid, orgId: scalar.uuid, orgName: scalar.text, name: scalar.text, handle: scalar.text })
    .openapi("AgentTwinCopy");
  const TwinView = z
    .object({
      copies: z
        .array(Copy)
        .openapi({ description: "The same agent in your other workspaces, trained as one with it." }),
      hidden: described.integer("Copies in workspaces you aren't in."),
      candidates: z.array(Copy).openapi({
        description: "Agents of its handle in your other workspaces, where you manage agents, that can join.",
      }),
      off: described.boolean("Taken out on purpose: it isn't joined on its own again."),
      syncedAt: z.date().nullable(),
      missing: z.array(z.object({ orgName: scalar.text, kind: z.enum(["connection", "skill"]), label: scalar.text })),
      craftOnly: described.boolean(
        "A separate operation among its workspaces (ADR doug-0035): only its craft crosses (instructions, skills, lessons, rules, preferences that name nothing of the other company).",
      ),
    })
    .openapi("AgentTwins");
  const TwinParams = OrgParams.extend({ agentId: scalar.uuid });
  const twinDeps = { db, pubsub: adapters.pubsub, carry };

  agentEndpoints.get(
    "/agents/{agentId}/twins",
    {
      summary: "The same agent in your other workspaces",
      description:
        "One agent in several workspaces is trained as one (ADR doug-0013): its name, role, instructions, memory, skills and what it may use are the same in every copy, kept so within a minute. Its model, key, computer, budget, routines and conversations are each workspace's.",
      params: TwinParams,
      responses: returns.ok(TwinView),
    },
    async (c, { orgId, agentId }, actorId) => c.json(await agentTwinView(db, actorId, orgId, agentId), 200),
  );

  agentEndpoints.post(
    "/agents/{agentId}/twins",
    {
      summary: "Train this agent as one with the same agent in another of your workspaces",
      description:
        "Joins it with `agentId` of the body (its copy in another workspace where you manage agents): what each knows is joined, nothing is lost, and from then on what trains one trains both.",
      params: TwinParams,
      body: objectBody({ agentId: scalar.uuid }),
      responses: returns.ok(TwinView),
    },
    async (c, { orgId, agentId }, actorId) => {
      const view = await joinTwin(twinDeps, actorId, orgId, agentId, c.req.valid("json").agentId);
      return c.json(view, 200);
    },
  );

  agentEndpoints.delete(
    "/agents/{agentId}/twins",
    {
      summary: "Train this agent here alone",
      description:
        "Takes this copy out: it keeps what it knows, and from then on is trained in this workspace alone. It isn't joined on its own again.",
      params: TwinParams,
      responses: returns.ok(TwinView),
    },
    async (c, { orgId, agentId }, actorId) => c.json(await leaveTwin(db, actorId, orgId, agentId), 200),
  );

  const SeparateOperation = z
    .object({
      on: scalar.boolean,
      names: z.array(scalar.text).openapi({ description: "Names kept here by hand: clients, projects, people." }),
      canEdit: described.boolean("Whether you may change it: the workspace's owners."),
      sharedSignIns: z
        .array(z.object({ id: scalar.uuid, label: scalar.text, workspaces: z.array(scalar.text) }))
        .openapi({
          description:
            "Connections here signed in with an account another workspace also uses: they reach what that account reaches, whatever this setting says.",
        }),
    })
    .openapi("SeparateOperation");

  agentEndpoints.get(
    "/separate-operation",
    {
      summary: "Whether this workspace is a separate operation",
      description:
        "A separate operation (ADR doug-0035): the copies of its agents in your other workspaces carry only their craft (instructions, skills, lessons, rules, preferences that name nothing of the other company), both ways; facts, decisions, notes, clients and connections stay in each. Needs `configure`.",
      responses: returns.ok(SeparateOperation),
    },
    async (c, { orgId }, actorId) => c.json(await getSeparateOperation(db, actorId, orgId), 200),
  );

  agentEndpoints.put(
    "/separate-operation",
    {
      summary: "Make this workspace a separate operation, or change the names it keeps",
      description:
        "Owners only. Turned on, what already crossed from the other companies since the copies were joined goes back within a minute (the originals stay where they were learned).",
      body: objectBody({
        on: scalar.optionalBoolean,
        names: z
          .array(z.string().max(200))
          .max(KEPT_NAMES_MAX * 2)
          .optional(),
      }),
      responses: returns.ok(SeparateOperation),
    },
    async (c, { orgId }, actorId) => c.json(await setSeparateOperation(db, actorId, orgId, c.req.valid("json")), 200),
  );

  return app;
}
