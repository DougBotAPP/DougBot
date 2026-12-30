import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  archiveAgent,
  type ConnectorDeps,
  type CustomDeps,
  completeOAuth,
  connectCustomServer,
  connectorGrantValidator,
  createApiKeyConnection,
  createArtifact,
  createChannel,
  createFileArtifact,
  type LocalAppRpcDeps,
  type McpConnect,
  runLocalAppRpc,
  saveCustomTools,
  saveLocalApp,
  setAgentHold,
  setAgentRepositories,
  setAgentScopes,
  setDataCatalogEntry,
  setOrgStanding,
  setWorkspacePause,
  startOAuth,
  updateGuardrailPolicies,
} from "../src";
import { addMember, type Fixture, setupEach } from "./fixtures";

/**
 * A mini-app's connector calls pass the same gate as an agent's: what an agent is never offered, or may only do on
 * a card a person decides, a mini-app can't do either (docs/adr/doug-0133-mini-apps.md).
 */
const setup = setupEach(afterEach);

/** An MCP server that lists `tools` and records each call that reaches it. */
function fakeServer(tools: { name: string; readOnlyHint?: boolean }[]) {
  const calls: string[] = [];
  const connect = (async () => ({
    listTools: async () => tools.map((t) => ({ description: t.name, inputSchema: { type: "object" }, ...t })),
    callTool: async (name: string) => {
      calls.push(name);
      return { content: `ran ${name}`, isError: false };
    },
    close: async () => {},
  })) as unknown as McpConnect;
  return { connect, calls };
}

const depsOf = (f: Fixture, extra: Partial<LocalAppRpcDeps> = {}): LocalAppRpcDeps => ({
  db: f.db,
  keyWrappers: [f.keyWrapper],
  publicUrl: "https://chat.example.com",
  artifacts: f.artifactDeps,
  ...extra,
});

/** A page saved as a mini-app: a person's own (no agent behind it), or the fixture agent's. */
async function appOf(f: Fixture, by: { userId: string; agent?: true }, uses: string[]) {
  const art = await createArtifact(
    f.artifactDeps,
    by.agent ? { type: "agent", agentId: f.agent.id, channelId: f.general.id } : { type: "person", userId: by.userId },
    f.org.id,
    { title: "Page", channelId: f.general.id, content: { kind: "html", html: "<h1>Page</h1>", uses } },
  );
  const saved = { db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps };
  return (await saveLocalApp(saved, by.userId, f.org.id, { artifactId: art.id })).app;
}

const call = (
  deps: LocalAppRpcDeps,
  f: Fixture,
  userId: string,
  appId: string,
  connector: string,
  tool: string,
  args: Record<string, unknown> = {},
) =>
  runLocalAppRpc(deps, userId, f.org.id, appId, {
    method: "dougbot/connectors/call",
    params: { connector, tool, args },
    engaged: true,
  });

const refusal = (code: string) => ({ ok: false, error: { code } });

async function customServer(f: Fixture, server: ReturnType<typeof fakeServer>) {
  const deps: CustomDeps = { ...depsOf(f), connect: server.connect, resolveHost: async () => ["93.184.216.34"] };
  const started = await connectCustomServer(deps, f.owner.id, f.org.id, {
    serverUrl: "https://tickets.example.com/mcp",
    apiKey: "fake_key_for_tests",
    label: "Tickets",
  });
  if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
  return { deps, id: started.server.id };
}

/** An account of a connector of ours, signed in through its fake vendor. */
async function signIn(f: Fixture, connector: string, http: typeof fetch) {
  const deps: ConnectorDeps = {
    ...depsOf(f),
    oauthApps: { [connector]: { clientId: "fake-client", clientSecret: "fake-secret" } },
    http,
  };
  const { state } = await startOAuth(deps, f.owner.id, f.org.id, connector);
  await completeOAuth(deps, { id: f.owner.id }, { state, code: "fake-code" });
  return depsOf(f, { oauthApps: deps.oauthApps, http });
}

function fakeVendor(scope: string) {
  const calls: string[] = [];
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/token")) {
      return Response.json({ access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 7200, scope });
    }
    if (pathname === "/2/users/me") return Response.json({ data: { id: "1234", username: "acme", name: "Acme" } });
    if (pathname.endsWith("/userinfo")) return Response.json({ sub: "1", email: "team@acme.com" });
    calls.push(`${init?.method ?? "GET"} ${pathname}`);
    return Response.json({ data: { id: "9876" }, messages: [] });
  }) as typeof fetch;
  return { http, calls };
}
const X_SCOPES = "tweet.read tweet.write users.read media.write dm.read dm.write offline.access";

describe("a mini-app's connector calls pass the agents' gate", () => {
  test("a server's tool runs only once an admin classified it, while the server lists it", async () => {
    const f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const server = fakeServer([
      { name: "list_tickets", readOnlyHint: true },
      { name: "update_ticket" },
      { name: "get_report" },
      { name: "create_note" },
    ]);
    const { deps, id } = await customServer(f, server);
    const names = ["list_tickets", "update_ticket", "get_report", "create_note", "get_unlisted", "Create_Note"];
    const app = await appOf(
      f,
      { userId: f.owner.id },
      names.map((n) => `${id}:${n}`),
    );
    const rpc = depsOf(f, { connect: server.connect });

    for (const name of names) {
      expect(await call(rpc, f, bob.id, app.id, id, name)).toMatchObject(refusal("tool_unavailable"));
    }

    await saveCustomTools(deps, f.owner.id, f.org.id, id, {
      label: "Tickets",
      tools: [
        { name: "list_tickets", access: "read", label: "" },
        { name: "update_ticket", access: "write", label: "" },
        { name: "get_report", access: "off", label: "" },
        { name: "create_note", access: "approval", label: "" },
      ],
    });
    server.calls.length = 0;
    expect(await call(rpc, f, bob.id, app.id, id, "list_tickets")).toMatchObject({ ok: true });
    expect(await call(rpc, f, bob.id, app.id, id, "update_ticket")).toMatchObject({ ok: true });
    expect(await call(rpc, f, bob.id, app.id, id, "get_report")).toMatchObject(refusal("tool_unavailable"));
    expect(await call(rpc, f, bob.id, app.id, id, "create_note")).toMatchObject(refusal("sensitive_tool_refused"));

    // Another spelling of a tool that asks is not that tool.
    expect(await call(rpc, f, bob.id, app.id, id, "Create_Note")).toMatchObject(refusal("tool_unavailable"));

    // The server stopped listing it: its old level no longer counts.
    await f.db
      .update(schema.customTools)
      .set({ removedAt: new Date() })
      .where(and(eq(schema.customTools.connectionId, id), eq(schema.customTools.name, "list_tickets")));
    expect(await call(rpc, f, bob.id, app.id, id, "list_tickets")).toMatchObject(refusal("tool_unavailable"));
    expect(server.calls).toEqual(["list_tickets", "update_ticket"]);
  });

  test("a catalog connector's tool outside our catalog never runs, whatever its name says", async () => {
    const f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, { connector: "github", apiKey: "ghp_fake" });
    const server = fakeServer([]);
    // `git_clone` is in the catalog as a tool of ours: the vendor's server is never asked for it.
    const names = ["get_gist", "create_gist", "git_clone"];
    const app = await appOf(
      f,
      { userId: f.owner.id },
      names.map((n) => `github:${n}`),
    );
    for (const name of names) {
      expect(await call(depsOf(f, { connect: server.connect }), f, bob.id, app.id, "github", name)).toMatchObject(
        refusal("tool_unavailable"),
      );
    }
    expect(server.calls).toEqual([]);
  });

  test("a post or a direct message, which a person sends from its card, never goes out", async () => {
    const f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const x = fakeVendor(X_SCOPES);
    const deps = await signIn(f, "x", x.http);
    x.calls.length = 0;
    const app = await appOf(f, { userId: f.owner.id }, ["x:create_post", "x:send_direct_message"]);
    for (const [tool, args] of [
      ["create_post", { text: "hi" }],
      ["send_direct_message", { to: "ana", text: "hi" }],
    ] as const) {
      expect(
        await runLocalAppRpc(deps, bob.id, f.org.id, app.id, {
          method: "dougbot/connectors/call",
          params: { connector: "x", tool, args },
          engaged: true,
        }),
      ).toMatchObject(refusal("sensitive_tool_refused"));
    }
    expect(x.calls).toEqual([]);
  });

  test("the workspace's budget and the server's monthly cap hold for paid calls, and each call is counted", async () => {
    const f = await setup();
    const x = fakeVendor(X_SCOPES);
    const deps = await signIn(f, "x", x.http);
    x.calls.length = 0;
    const app = await appOf(f, { userId: f.owner.id }, ["x:get_mentions"]);
    const mentions = (d: LocalAppRpcDeps) => call(d, f, f.owner.id, app.id, "x", "get_mentions");

    expect(await mentions({ ...deps, monthlyCaps: { x: 1 } })).toMatchObject({ ok: true });
    const [used] = await f.db.select().from(schema.connectorUsageDays);
    expect(used).toMatchObject({ connector: "x", calls: 1 });
    expect(await mentions({ ...deps, monthlyCaps: { x: 1 } })).toMatchObject(refusal("upstream_error"));

    await f.db
      .update(schema.organizations)
      .set({ limitConnectorNanoUsd: 0 })
      .where(eq(schema.organizations.id, f.org.id));
    expect(await mentions(deps)).toMatchObject(refusal("upstream_error"));
    expect(x.calls).toHaveLength(1);
  });

  test("the team's Gmail needs an agent's own grant: a person's page never reads it", async () => {
    const f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const google = fakeVendor("openid email https://www.googleapis.com/auth/gmail.modify");
    const deps = await signIn(f, "google-workspace", google.http);
    google.calls.length = 0;
    const app = await appOf(f, { userId: f.owner.id }, ["google-workspace:gmail_search"]);
    expect(await call(deps, f, bob.id, app.id, "google-workspace", "gmail_search")).toMatchObject(
      refusal("agent_denied"),
    );
    expect(google.calls).toEqual([]);
  });

  test("opening a colleague's page never uses the viewer's own connection", async () => {
    const f = await setup();
    const ana = await addMember(f.db, f.org.id, "member", "Ana");
    await createApiKeyConnection(depsOf(f), ana.id, f.org.id, {
      connector: "linear",
      apiKey: "lin_fake",
      personal: true,
    });
    const server = fakeServer([]);
    const deps = depsOf(f, { connect: server.connect });
    const page = await appOf(f, { userId: f.owner.id }, ["linear:list_issues"]);
    expect(await call(deps, f, ana.id, page.id, "linear", "list_issues")).toMatchObject(refusal("agent_denied"));
    expect(server.calls).toEqual([]);

    // With the team's account there too, it is the one the page uses.
    await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, { connector: "linear", apiKey: "lin_team" });
    const used: (string | null | undefined)[] = [];
    const watched: McpConnect = async (connection, headers) => {
      used.push(headers.authorization);
      return server.connect(connection, headers);
    };
    expect(await call(depsOf(f, { connect: watched }), f, ana.id, page.id, "linear", "list_issues")).toMatchObject({
      ok: true,
    });
    expect(used).toEqual(["Bearer lin_team"]);
  });

  test("a member's own page uses none of the team's connections: only who manages them puts them on a page", async () => {
    const f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, { connector: "github", apiKey: "ghp_fake" });
    const server = fakeServer([]);
    const deps = depsOf(f, { connect: server.connect });
    const bobs = await appOf(f, { userId: bob.id }, ["github:list_issues"]);
    // Whoever opens it: what the page does is its author's.
    for (const viewer of [bob.id, f.owner.id]) {
      expect(await call(deps, f, viewer, bobs.id, "github", "list_issues")).toMatchObject(refusal("agent_denied"));
    }
    expect(server.calls).toEqual([]);
    const owners = await appOf(f, { userId: f.owner.id }, ["github:list_issues"]);
    expect(await call(deps, f, bob.id, owners.id, "github", "list_issues")).toMatchObject({ ok: true });
  });

  test("a role that only reads changes nothing through a mini-app", async () => {
    const f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, { connector: "github", apiKey: "ghp_fake" });
    const app = await appOf(f, { userId: f.owner.id }, ["github:list_issues", "github:issue_write"]);
    await f.db.update(schema.orgRoles).set({ permissions: [] }).where(eq(schema.orgRoles.orgId, f.org.id));
    const server = fakeServer([]);
    const deps = depsOf(f, { connect: server.connect });
    expect(await call(deps, f, bob.id, app.id, "github", "issue_write")).toMatchObject(refusal("forbidden"));
    expect(await call(deps, f, bob.id, app.id, "github", "list_issues")).toMatchObject({ ok: true });
    expect(server.calls).toEqual(["list_issues"]);
  });

  test("an archived agent's mini-apps lose its connections", async () => {
    const f = await setup();
    await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, { connector: "github", apiKey: "ghp_fake" });
    const app = await appOf(f, { userId: f.owner.id, agent: true }, ["github:list_issues"]);
    const server = fakeServer([]);
    const deps = depsOf(f, { connect: server.connect });
    expect(await call(deps, f, f.owner.id, app.id, "github", "list_issues")).toMatchObject({ ok: true });
    await archiveAgent(f.db, f.owner.id, f.org.id, f.agent.id);
    expect(await call(deps, f, f.owner.id, app.id, "github", "list_issues")).toMatchObject(refusal("agent_denied"));
    expect(server.calls).toEqual(["list_issues"]);
  });

  test("a tool turned off on the agent's page is off in its mini-apps", async () => {
    const f = await setup();
    const github = await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, {
      connector: "github",
      apiKey: "ghp_fake",
    });
    const app = await appOf(f, { userId: f.owner.id, agent: true }, ["github:list_issues", "github:issue_write"]);
    // As the agent's page saves it: by the name the agent sees.
    await setAgentScopes(
      f.db,
      f.owner.id,
      f.org.id,
      f.agent.id,
      [
        { connectionId: github.id, scope: "github:issues.read" },
        { connectionId: github.id, scope: "github:issues.write" },
      ],
      connectorGrantValidator,
    );
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: github.id, scope: "deny:github_issue_write" });
    const server = fakeServer([]);
    const deps = depsOf(f, { connect: server.connect });
    expect(await call(deps, f, f.owner.id, app.id, "github", "issue_write")).toMatchObject(refusal("agent_denied"));
    expect(await call(deps, f, f.owner.id, app.id, "github", "list_issues")).toMatchObject({ ok: true });
    expect(server.calls).toEqual(["list_issues"]);
  });

  test("arguments are checked, and an id stays one part of the vendor's address", async () => {
    const f = await setup();
    const x = fakeVendor(X_SCOPES);
    const deps = await signIn(f, "x", x.http);
    x.calls.length = 0;
    const app = await appOf(f, { userId: f.owner.id }, ["x:get_post"]);
    const get = (args: Record<string, unknown>) => call(deps, f, f.owner.id, app.id, "x", "get_post", args);
    for (const args of [{}, { id: 1 }, { id: "1", extra: true }]) {
      expect(await get(args)).toMatchObject(refusal("invalid_request"));
    }
    expect(await get({ id: ".." })).toMatchObject(refusal("upstream_error"));
    expect(x.calls).toEqual([]);
    await get({ id: "../dm_events" });
    expect(x.calls).toEqual(["GET /2/tweets/..%2Fdm_events"]);
  });

  test("the workspace's data catalog holds: a sensitive source is refused, a confidential one answers masked", async () => {
    const f = await setup();
    const github = await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, {
      connector: "github",
      apiKey: "ghp_fake",
    });
    const app = await appOf(f, { userId: f.owner.id }, ["github:list_issues"]);
    const server = fakeServer([]);
    let content = JSON.stringify({ by: "ana@acme.com", n: 7 });
    const connect = (async (...a: Parameters<McpConnect>) => ({
      ...(await server.connect(...a)),
      callTool: async () => ({ content, isError: false }),
    })) as McpConnect;
    const issues = () => call(depsOf(f, { connect }), f, f.owner.id, app.id, "github", "list_issues");
    const classify = (classification: "confidencial" | "sensivel") =>
      setDataCatalogEntry(f.db, f.owner.id, f.org.id, "connection", github.id, { classification });

    expect(await issues()).toEqual({ ok: true, result: { by: "ana@acme.com", n: 7 } });
    await classify("confidencial");
    const masked = await issues();
    expect(masked).toMatchObject({ ok: true, result: { n: 7 } });
    expect(JSON.stringify(masked)).not.toContain("ana@acme.com");
    // A number is data too.
    content = JSON.stringify({ cpf: 52998224725 });
    expect(JSON.stringify(await issues())).not.toContain("52998224725");
    await classify("sensivel");
    expect(await issues()).toMatchObject(refusal("sensitive_tool_refused"));
  });

  test("the workspace's guardrails hold: approvals, DLP and the kill switch", async () => {
    const f = await setup();
    await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, { connector: "github", apiKey: "ghp_fake" });
    const app = await appOf(f, { userId: f.owner.id }, ["github:issue_write", "github:list_issues"]);
    const server = fakeServer([]);
    const run = (tool: string, args = {}) =>
      call(depsOf(f, { connect: server.connect }), f, f.owner.id, app.id, "github", tool, args);
    const cpf = { body: "CPF 529.982.247-25" };

    await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, { dlp: { mode: "block" } });
    expect(await run("issue_write", cpf)).toMatchObject(refusal("forbidden"));
    await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, { dlp: { mode: "approve" } });
    expect(await run("issue_write", cpf)).toMatchObject(refusal("sensitive_tool_refused"));
    await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, {
      dlp: { mode: "off" },
      requireApproval: { tools: ["github_issue_write"] },
    });
    expect(await run("issue_write")).toMatchObject(refusal("sensitive_tool_refused"));
    expect(server.calls).toEqual([]);
    expect(await run("list_issues")).toMatchObject({ ok: true });
    await setWorkspacePause(f.db, f.owner.id, f.org.id, { allAgents: true });
    expect(await run("list_issues")).toMatchObject(refusal("forbidden"));
    expect(server.calls).toEqual(["list_issues"]);
  });

  test("a held agent or workspace, and an agent's repository list, hold in its mini-apps", async () => {
    const f = await setup();
    await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, { connector: "github", apiKey: "ghp_fake" });
    const app = await appOf(f, { userId: f.owner.id, agent: true }, ["github:list_issues"]);
    const server = fakeServer([]);
    const issues = (repo: string) =>
      call(depsOf(f, { connect: server.connect }), f, f.owner.id, app.id, "github", "list_issues", {
        owner: "acme",
        repo,
      });
    await setAgentRepositories(f.db, f.owner.id, f.org.id, f.agent.id, ["acme/site"]);
    expect(await issues("payroll")).toMatchObject(refusal("agent_denied"));
    expect(await issues("site")).toMatchObject({ ok: true });

    await setAgentHold(f.db, f.org.id, f.agent.id, { held: true, reason: null });
    expect(await issues("site")).toMatchObject(refusal("forbidden"));
    await setAgentHold(f.db, f.org.id, f.agent.id, { held: false, reason: null });
    expect(await issues("site")).toMatchObject({ ok: true });
    await setOrgStanding({ db: f.db, pubsub: f.pubsub }, f.org.id, { state: "hold", reason: null, notice: "shown" });
    expect(await issues("site")).toMatchObject(refusal("forbidden"));
    expect(server.calls).toHaveLength(2);
  });

  test("saving an agent's page can't add connected tools to what the agent declared", async () => {
    const f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const page = async (by: { userId: string } | null) =>
      (
        await createArtifact(
          f.artifactDeps,
          by ? { type: "person", ...by } : { type: "agent", agentId: f.agent.id, channelId: f.general.id },
          f.org.id,
          {
            title: "Page",
            channelId: f.general.id,
            content: { kind: "html", html: "<h1>Page</h1>", uses: ["github:list_issues"] },
          },
        )
      ).id;
    const save = (artifactId: string, uses: string[]) =>
      saveLocalApp({ db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps }, bob.id, f.org.id, {
        artifactId,
        manifest: { version: 1, uses },
      });
    const agents = await page(null);
    await expect(save(agents, ["github:list_issues", "github:issue_write"])).rejects.toMatchObject({
      code: "local_app.uses_not_declared",
    });
    expect((await save(agents, ["state", "github:list_issues"])).created).toBe(true);
    // Their own page runs on no agent's grants.
    expect((await save(await page({ userId: bob.id }), ["github:issue_write"])).created).toBe(true);
  });

  test("an agent that asks before every change makes none through its mini-apps", async () => {
    const f = await setup();
    await createApiKeyConnection(depsOf(f), f.owner.id, f.org.id, { connector: "github", apiKey: "ghp_fake" });
    const app = await appOf(f, { userId: f.owner.id, agent: true }, ["github:list_issues", "github:issue_write"]);
    const server = fakeServer([]);
    const run = (tool: string) => call(depsOf(f, { connect: server.connect }), f, f.owner.id, app.id, "github", tool);
    expect(await run("issue_write")).toMatchObject({ ok: true });
    await f.db.update(schema.agents).set({ approvalsLevel: "always" }).where(eq(schema.agents.id, f.agent.id));
    expect(await run("issue_write")).toMatchObject(refusal("sensitive_tool_refused"));
    expect(await run("list_issues")).toMatchObject({ ok: true });
    expect(server.calls).toEqual(["issue_write", "list_issues"]);
  });

  test("a page never sends out a Drive file its author can't open, whoever clicks", async () => {
    const f = await setup();
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const ana = await addMember(f.db, f.org.id, "member", "Ana");
    const google = fakeVendor("openid email https://www.googleapis.com/auth/drive");
    const deps = await signIn(f, "google-workspace", google.http);
    google.calls.length = 0;
    const fileOf = async (userId: string, channelId: string) =>
      (
        await createFileArtifact(f.artifactDeps, { type: "person", userId }, f.org.id, {
          title: "Salaries",
          channelId,
          name: "salaries.txt",
          contentType: "text/plain",
          bytes: new TextEncoder().encode("private"),
        })
      ).id;
    // Everyone may manage the connections here, so the file is the only thing in the way.
    await f.db
      .update(schema.orgRoles)
      .set({ permissions: ["post", "upload_files", "manage_connectors"] })
      .where(eq(schema.orgRoles.orgId, f.org.id));
    const app = await appOf(f, { userId: bob.id }, ["google-workspace:drive_create_file"]);
    const send = async (userId: string, artifact_id: string) =>
      call(deps, f, userId, app.id, "google-workspace", "drive_create_file", { name: "x", artifact_id });
    const hers = await createChannel(f.db, f.owner.id, f.org.id, { name: "payroll", visibility: "private" });
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: hers.id, userId: ana.id });
    expect(await send(ana.id, await fileOf(ana.id, hers.id))).toMatchObject(refusal("upstream_error"));
    expect(google.calls).toEqual([]);
    await send(bob.id, await fileOf(bob.id, f.general.id));
    expect(google.calls.length).toBeGreaterThan(0);
  });
});
