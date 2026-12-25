import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { type ConnectorDeps, createApiKeyConnection, createNativeConnectorToolSource, type ToolContext } from "../src";
import { type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const TOKEN = "fake-fixture-vercel-token";
const deployment = (id: string, created: number, more: Record<string, unknown> = {}) => ({
  uid: id,
  name: "loja",
  url: `${id}.vercel.app`,
  state: "READY",
  created,
  meta: { githubCommitRef: "main", githubCommitMessage: "Frete" },
  ...more,
});

/** Vercel's REST API, in memory: an account with one project of its own and a team with another. */
function fakeVercel(answers: Record<string, (url: URL) => Response | undefined> = {}) {
  const calls: { method: string; path: string; query: Record<string, string>; body: unknown }[] = [];
  const http = (async (to: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(to));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
    });
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN}`) {
      return Response.json(
        { error: { code: "forbidden", message: "Not authorized", invalidToken: true } },
        { status: 403 },
      );
    }
    const said = answers[url.pathname]?.(url);
    if (said) return said;
    const team = url.searchParams.get("teamId");
    if (url.pathname === "/v2/user") return Response.json({ user: { id: "u1", username: "ada" } });
    if (url.pathname === "/v2/teams") return Response.json({ teams: [{ id: "team_1", slug: "acme" }] });
    if (url.pathname === "/v10/projects") {
      const project = team ? { id: "prj_2", name: "site" } : { id: "prj_1", name: "loja" };
      return Response.json({ projects: [{ ...project, link: { org: "acme", repo: project.name } }] });
    }
    if (url.pathname === "/v6/deployments") {
      return Response.json({ deployments: [team ? deployment("dpl_new", 2000) : deployment("dpl_old", 1000)] });
    }
    if (url.pathname.startsWith("/v13/deployments/")) {
      return Response.json(deployment("dpl_old", 1000, { id: "dpl_old", projectId: "prj_1", target: "production" }));
    }
    if (url.pathname.endsWith("/events"))
      return Response.json([{ text: "Installing" }, { payload: { text: "Error: x" } }]);
    // Promoting answers with nothing.
    if (url.pathname.includes("/promote/")) return new Response(null, { status: 201 });
    return Response.json({ error: { message: "Not found" } }, { status: 404 });
  }) as typeof fetch;
  return { http, calls };
}

const deps = (http: typeof fetch): ConnectorDeps => ({
  db: f.db,
  keyWrappers: [f.keyWrapper],
  publicUrl: "https://chat.example.com",
  http,
  resolveHost: async () => ["93.184.216.34"],
});

async function world(http: typeof fetch) {
  f = await setup({
    toolSources: [{ name: "native", tools: (ctx) => createNativeConnectorToolSource(deps(http)).tools(ctx) }],
  });
  const ctx = await runContext(f);
  const row = await createApiKeyConnection(deps(http), f.owner.id, f.org.id, { connector: "vercel", apiKey: TOKEN });
  return { ctx, row };
}

async function call(ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const r = await f.tools?.invoke(ctx, { toolUseId: `tu_${Math.random()}`, name, input });
  if (r?.type !== "result") throw new Error(`expected a result, got ${r?.type}`);
  return r.output;
}

test("a token connects its account, and one Vercel refuses is said in words", async () => {
  const vc = fakeVercel();
  const { row } = await world(vc.http);
  expect(row).toMatchObject({ accountLabel: "ada", accountId: "u1" });
  await expect(
    createApiKeyConnection(deps(vc.http), f.owner.id, f.org.id, {
      connector: "vercel",
      apiKey: "another-fake-fixture-token",
    }),
  ).rejects.toThrow("Vercel refused the access token");
});

test("a read with no team looks in the account and every team, newest first; a named one asks only it", async () => {
  const vc = fakeVercel();
  const { ctx } = await world(vc.http);
  const projects = (await call(ctx, "vercel_list_projects", {})).content;
  expect(projects).toContain('"name":"loja"');
  expect(projects).toContain('"name":"site","team":"acme"');
  const list = (await call(ctx, "vercel_list_deployments", {})).content;
  expect(list.indexOf("dpl_new")).toBeLessThan(list.indexOf("dpl_old"));
  vc.calls.length = 0;
  await call(ctx, "vercel_list_deployments", { team: "acme", project: "loja" });
  expect(vc.calls).toMatchObject([{ path: "/v6/deployments", query: { slug: "acme", app: "loja" } }]);
  const log = await call(ctx, "vercel_get_deployment_build_logs", { deployment: "https://dpl_old.vercel.app/a" });
  expect(vc.calls.at(-1)?.path).toBe("/v3/deployments/dpl_old.vercel.app/events");
  expect(log.content).toContain("Installing\nError: x");
});

test("a team the token can't read is left out while another answers", async () => {
  const vc = fakeVercel({
    "/v10/projects": (url) =>
      url.searchParams.get("teamId")
        ? undefined
        : Response.json({ error: { message: "Only the team's scope" } }, { status: 403 }),
  });
  const { ctx } = await world(vc.http);
  const out = await call(ctx, "vercel_list_projects", {});
  expect(out.isError).toBeFalsy();
  expect(out.content).toContain('"name":"site"');
});

test("publishing asks a person first, and a deleted token marks the connection to reconnect", async () => {
  const vc = fakeVercel();
  const { ctx, row } = await world(vc.http);
  for (const name of ["vercel_redeploy", "vercel_promote_deployment"]) {
    const ask = await f.tools?.invoke(ctx, {
      toolUseId: `tu_${name}`,
      name,
      input: { deployment: "dpl_old", why: "The last one broke the checkout and customers can't pay since 9 am." },
    });
    expect(ask?.type).toBe("approval");
  }
  expect(vc.calls.some((c) => c.method === "POST")).toBe(false);
  await f.close();
  const gone = fakeVercel({
    "/v2/teams": () => Response.json({ error: { message: "Not authorized", invalidToken: true } }, { status: 403 }),
  });
  const again = await world(gone.http);
  const out = await call(again.ctx, "vercel_list_projects", {});
  expect(out).toMatchObject({ isError: true, data: { code: "connector.needs_reconnect" } });
  const [marked] = await f.db
    .select()
    .from(schema.connectorConnections)
    .where(eq(schema.connectorConnections.id, again.row.id));
  expect(marked?.status).toBe("needs_reconnect");
  void row;
});
