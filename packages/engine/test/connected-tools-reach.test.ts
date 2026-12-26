import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  caches,
  createToolGateway,
  DIRECTORY_MAX_TOOLS,
  describeCapabilities,
  EVERY_TOOL,
  grantScopes,
  invokeToolForRun,
  pendingConnectors,
  postPersonMessage,
  presentTools,
  rankTools,
  searchTools,
  type ToolDefinition,
  type ToolReload,
  toolDenyScope,
  unwrapToolCall,
} from "../src";
import { resolveCall } from "../src/tools/directory";
import { type Fixture, setup } from "./fixtures";

/**
 * A connected and allowed app's tools reach an agent that runs as a CLI session (issue #685): what its own
 * `tool_search`, `tool_describe` and `tool_call` answer for an app of any size, and what they say when it has none.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const CHAT = "0b5c7f3e-1d2a-4c8b-9e6f-2a7d4c1b9e11";
const OF = ["message", "channel", "user", "file", "reminder", "bookmark", "reaction", "thread", "emoji", "group"];
const VERBS = ["list", "get", "send", "create", "archive"];
const named = (name: string, description: string, more: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description,
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  scope: `custom:${CHAT}:read`,
  connectionId: CHAT,
  connectorLabel: "Slack",
  execute: async (input) => ({ content: `${name} ok ${JSON.stringify(input)}` }),
  ...more,
});
/** An app the size of the real ones: more tools than a list takes, so the gateway shows it as a directory. */
const bigApp = () =>
  OF.flatMap((what) => VERBS.map((verb) => named(`slack_${verb}_${what}`, `[Slack] ${verb} a ${what}.`)));
const say: ToolDefinition = {
  name: "say_now",
  description: "Say one line now.",
  inputSchema: { type: "object", properties: {} },
  scope: "",
  execute: async () => ({ content: "said" }),
};

async function cliRun(
  source: { tools: () => ToolDefinition[]; reload?: (names: readonly string[]) => ToolReload },
  options: { grant?: string | null; groups?: string[] | null; cli?: boolean } = {},
) {
  f = await setup();
  const tools = createToolGateway({
    sources: [
      {
        name: "fake",
        tools: async () => [say, ...source.tools()],
        ...(source.reload ? { reload: async (_ctx, names) => source.reload?.(names) as ToolReload } : {}),
      },
    ],
  });
  const grant = options.grant === undefined ? `custom:${CHAT}:read` : options.grant;
  if (grant) await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: CHAT, scope: grant }]);
  const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "hi",
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
      ...(options.groups ? { transcript: { toolGroups: options.groups } as never } : {}),
    })
    .returning();
  const id = { orgId: f.org.id, agentId: f.agent.id, runId: run?.id ?? "", machineId: "" };
  const deps = { db: f.db, pubsub: f.pubsub, tools };
  // `cli: false`: the same run on any other brain, whose search is `find_tools`.
  await f.db
    .update(schema.agents)
    .set({ cliSession: options.cli !== false })
    .where(eq(schema.agents.id, f.agent.id));
  return async (name: string, input: Record<string, unknown>) => {
    const r = await invokeToolForRun(deps, id, { id: `c_${Math.random()}`, name, input });
    return r.result;
  };
}

/** A connection row, as Settings › Connected apps has it. */
async function connection(over: Partial<typeof schema.connectorConnections.$inferInsert> = {}) {
  await f.db.insert(schema.connectorConnections).values({
    id: CHAT,
    orgId: f.org.id,
    connector: `custom:${CHAT}`,
    label: "Slack",
    serverUrl: "https://mcp.example.com/mcp",
    authType: "none",
    toolPrefix: "slack",
    reviewedAt: new Date(),
    createdByUserId: f.owner.id,
    ...over,
  });
}

for (const groups of [null, [EVERY_TOOL], []])
  test(`a big app's real tools are searched, read and run (tool groups ${JSON.stringify(groups)})`, async () => {
    expect(bigApp().length).toBeGreaterThan(DIRECTORY_MAX_TOOLS);
    const call = await cliRun({ tools: bigApp }, { groups });
    const found = JSON.parse((await call("tool_search", { query: "slack send message" })).content);
    expect(found[0]).toMatchObject({ name: "slack_send_message", inputSchema: expect.any(Object) });
    // The exact call the runner's hook gives after Claude Code's own ToolSearch misses (#687).
    const [read] = JSON.parse((await call("tool_describe", { names: ["slack_send_message"] })).content);
    expect(read).toMatchObject({ name: "slack_send_message", inputSchema: { required: ["id"] } });
    expect((await call("tool_call", { name: "slack_send_message", arguments: { id: "1" } })).content).toContain("ok");
  });

test("a second batch on the same CLI run drops a newly denied schema and a direct call checks again", async () => {
  const call = await cliRun({ tools: bigApp }, { groups: [] });
  const hidden = "slack_get_file";
  const allowed = "slack_list_user";
  const search = async () => JSON.parse((await call("tool_search", { queries: ["list users", hidden] })).content);
  const first = await search();
  expect(first[0]).toMatchObject({ name: hidden, inputSchema: expect.any(Object) });
  expect(first[1]).toMatchObject({ name: allowed, inputSchema: expect.any(Object) });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: CHAT, scope: toolDenyScope(hidden) }]);
  const next = await search();
  expect(next.found[0]).toMatchObject({ name: allowed, inputSchema: expect.any(Object) });
  expect(next.found.map((row: { name: string }) => row.name)).not.toContain(hidden);
  expect(next.note).toContain(hidden);
  expect((await call("tool_call", { name: hidden, arguments: { id: "1" } })).isError).toBe(true);
  expect((await call("tool_call", { name: allowed, arguments: { id: "1" } })).content).toContain("ok");
});

test("a tool by the name Claude Code writes, or without its app's prefix, is read all the same", async () => {
  const call = await cliRun({ tools: bigApp });
  const read = JSON.parse(
    (await call("tool_describe", { names: ["mcp__agentes__slack_send_message", "send_message", "slack-get-file"] }))
      .content,
  );
  expect(read.map((t: { name: string }) => t.name)).toEqual([
    "slack_send_message",
    "slack_send_message",
    "slack_get_file",
  ]);
  const found = JSON.parse((await call("tool_search", { query: "mcp__agentes__slack_get_file" })).content);
  expect(found[0].name).toBe("slack_get_file");
});

test("a session told of find_tools and use_tool, as other runs are, finds and runs the same tools", async () => {
  const call = await cliRun({ tools: bigApp });
  const found = await call("tool_call", { name: "find_tools", arguments: { query: "slack send message" } });
  expect(JSON.parse(found.content)[0].name).toBe("slack_send_message");
  const inner = { name: "slack_send_message", arguments: { id: "1" } };
  expect((await call("tool_call", { name: "use_tool", arguments: inner })).content).toContain("slack_send_message ok");
});

test("searching an app by its name lists every tool of it, not only the best few", async () => {
  const call = await cliRun({ tools: bigApp });
  const answer = JSON.parse((await call("tool_search", { query: "Slack" })).content);
  expect(answer.all.Slack).toHaveLength(bigApp().length);
});

test("an app connected but not given: the search says so, never an empty answer", async () => {
  const call = await cliRun({ tools: bigApp }, { grant: null });
  await connection();
  const answer = (await call("tool_search", { query: "slack send message" })).content;
  expect(answer).toContain("slack_send_message");
  expect(answer).toContain("Not allowed for you yet");
  const [read] = JSON.parse((await call("tool_describe", { names: ["slack_send_message"] })).content);
  expect(read.error).toContain("Not allowed");
});

test("an app whose list failed is listed again by the search, and the tool is found in the same turn", async () => {
  let up = false;
  const asked: string[][] = [];
  const call = await cliRun({
    tools: () => (up ? bigApp() : []),
    reload: (names) => {
      asked.push([...names]);
      up = names.some((n) => n.startsWith("slack_"));
      return { reloaded: up, problems: [] };
    },
  });
  await connection();
  const found = JSON.parse((await call("tool_search", { query: "slack send message" })).content);
  expect(found[0].name).toBe("slack_send_message");
  expect(asked.length).toBe(1);
  // A search about something else asks no server again.
  up = false;
  await call("tool_search", { query: "say one line" });
  expect(asked.length).toBe(1);
});

test("a tool the server gained after its review: the agent hears an admin has to turn it on", async () => {
  const call = await cliRun({ tools: bigApp });
  await connection();
  await f.db.insert(schema.customTools).values({ orgId: f.org.id, connectionId: CHAT, name: "pin_message" });
  expect((await call("tool_search", { query: "slack pin" })).content).toContain("slack_pin_message");
  const [read] = JSON.parse((await call("tool_describe", { names: ["slack_pin_message"] })).content);
  expect(read.error).toContain("an admin hasn't turned on yet");
  // Nothing of it for an agent the app was never given to.
  await f.db.delete(schema.agentScopes);
  caches.scopes.clear();
  expect((await call("tool_search", { query: "slack pin" })).content).not.toContain("pin_message");
});

test("find_tools, every other brain's search, lists a failed app again and says why when it still fails", async () => {
  const message = "Slack: its tools can't be loaded right now: the server didn't answer in time.";
  let up = false;
  const call = await cliRun(
    {
      tools: () => (up ? bigApp() : []),
      reload: (names) =>
        names.some((n) => n.startsWith("slack_")) && !up
          ? { reloaded: false, problems: [{ connectionId: CHAT, message }] }
          : { reloaded: up, problems: [] },
    },
    { groups: [EVERY_TOOL], cli: false },
  );
  await connection();
  expect((await call("find_tools", { query: "slack send message" })).content).toContain(message);
  up = true;
  expect((await call("find_tools", { query: "mandar mensagem no Slack" })).content).toContain("slack_send_message");
});

test("an app that still can't be listed: the search and the description say why", async () => {
  const message = "Slack: its tools can't be loaded right now: the server didn't answer in time.";
  const call = await cliRun({
    tools: () => [],
    reload: (names) => ({
      reloaded: false,
      problems: names.some((n) => n.startsWith("slack_")) ? [{ connectionId: CHAT, message }] : [],
    }),
  });
  await connection();
  expect((await call("tool_search", { query: "slack" })).content).toContain(message);
  expect((await call("tool_describe", { names: ["slack_send_message"] })).content).toContain(message);
});

test("words find a tool however its server writes its name, in the person's language too", () => {
  const tool = (name: string, description: string) => ({ name, description, inputSchema: { type: "object" } }) as never;
  const all = [
    tool("metricool_getScheduledPosts", "[Metricool] Posts already planned for a brand."),
    tool("slack_list_messages", "[Slack] Fetches a conversation's history."),
    tool("google_sheets_append_row", "[Google Sheets] Appends values."),
    tool("vault_save", "Save a login to the Vault for the team and the agents."),
    tool("hubspot_search_contacts", "[HubSpot] Finds people."),
  ];
  const first = (query: string) => searchTools(all, { query })[0]?.name;
  expect(first("scheduled posts")).toBe("metricool_getScheduledPosts");
  expect(first("send a message to the team")).toBe("slack_list_messages");
  expect(first("ler as mensagens do canal")).toBe("slack_list_messages");
  expect(first("adicionar linha na planilha")).toBe("google_sheets_append_row");
  expect(first("contato do cliente")).toBe("hubspot_search_contacts");
});

test("tool_call takes the shapes models really send, and never runs a call with its arguments lost", () => {
  const ok = { ok: true as const, name: "slack_send_message", input: { id: "1" } };
  expect(unwrapToolCall({ name: "slack_send_message", arguments: '{"id":"1"}' })).toEqual(ok);
  expect(unwrapToolCall({ tool: "slack_send_message", arguments: { id: "1" } })).toEqual(ok);
  expect(unwrapToolCall({ name: "slack_send_message", input: { id: "1" } })).toEqual(ok);
  expect(unwrapToolCall({ name: "slack_send_message", id: "1" })).toEqual(ok);
  expect(unwrapToolCall({ name: "mcp__agentes__slack_send_message", arguments: { id: "1" } })).toEqual(ok);
  expect(unwrapToolCall({ name: "slack_send_message" })).toEqual({ ...ok, input: {} });
  expect(unwrapToolCall({ name: "slack_send_message", arguments: "not json" }).ok).toBe(false);
  expect(unwrapToolCall({ name: "mcp__agentes__tool_call" }).ok).toBe(false);
});

test("a CLI session's prompt sends it to the search it has, never to a directory's", async () => {
  const write = named("slack_post_note", "[Slack] Post a note.", { scope: `custom:${CHAT}:write`, sensitive: true });
  for (const groups of [null, [EVERY_TOOL], []]) {
    const listed = presentTools([say, ...bigApp(), write], (t) => t.sensitive === true, groups);
    expect(listed.some((t) => t.name.endsWith("find_tools"))).toBe(true);
    const text = describeCapabilities(listed, [], false, { compact: true });
    expect(text).toContain("- Connected apps: Slack");
    expect(text).not.toContain("find_tools");
    expect(text).not.toContain("use_tool");
    expect(text).toContain("apps' tools taking `why`");
  }
});

test("an allowed app whose tools didn't come is never told as not enabled", async () => {
  f = await setup();
  await connection();
  await f.db.insert(schema.customTools).values({
    orgId: f.org.id,
    connectionId: CHAT,
    name: "send_message",
    access: "read",
    confirmedAt: new Date(),
  });
  const reason = async () =>
    (await pendingConnectors(f.db, f.org.id, new Set(), f.agent.id)).find((p) => p.label === "Slack")?.reason ?? "";
  await f.db.delete(schema.agentScopes);
  expect(await reason()).toContain("not enabled for you");
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: CHAT, scope: `custom:${CHAT}:read` }]);
  expect(await reason()).not.toContain("not enabled");
  expect(await reason()).toContain("didn't load");
  await f.db.update(schema.connectorConnections).set({ status: "needs_reconnect" });
  expect(await reason()).toContain("Reconnect");
});

test("a field of our own tools written by the name models give it runs; two names for one field are never merged", async () => {
  f = await setup();
  const seen: unknown[] = [];
  const own = (name: string, field: string): ToolDefinition => ({
    name,
    description: name,
    inputSchema: {
      type: "object",
      properties: { [field]: { type: "string" }, limit: { type: "integer" } },
      required: [field],
      additionalProperties: false,
    },
    scope: "",
    execute: async (input) => {
      seen.push(input);
      return { content: "ok" };
    },
  });
  const tools = createToolGateway({
    sources: [{ name: "own", tools: async () => [own("whatsapp_read", "conversation"), own("send_dm", "person")] }],
  });
  const ctx = { db: f.db, orgId: f.org.id, agentId: f.agent.id, runId: "", channelId: "", threadRootId: "" };
  const call = async (name: string, input: unknown) => {
    const r = await tools.invoke(ctx as never, { toolUseId: `t_${Math.random()}`, name, input: input as never });
    return r.type === "result" ? r.output : null;
  };
  expect((await call("whatsapp_read", { conversation_id: "c1", limit: 3, toolSummary: "x" }))?.content).toBe("ok");
  expect((await call("send_dm", { to: "Ana" }))?.content).toBe("ok");
  expect(seen).toEqual([{ conversation: "c1", limit: 3 }, { person: "Ana" }]);
  // Both said, nothing said, or something else: refused, never guessed.
  for (const input of [{ person: "Ana", to: "Bia" }, {}, { who: "Ana" }, "Ana"])
    expect((await call("send_dm", input))?.content).toStartWith("Invalid input:");
  expect(seen).toHaveLength(2);
});

test("a word is found in Portuguese, in camelCase and inside an app's two-part name, by either search", () => {
  const tools = [
    named("crm_createDeal", "[HubSpot] Creates a record.", { connectorLabel: "HubSpot" }),
    named("gh_open_item", "[GitHub] Opens one.", { connectorLabel: "GitHub", connectionId: `${CHAT}2` }),
    named("other_ping", "[Other] Answers.", { connectorLabel: "Other", connectionId: `${CHAT}3` }),
  ];
  const first = (query: string) => rankTools(tools, "", query)[0]?.name;
  expect(first("criar negócio")).toBe("crm_createDeal");
  expect(first("deal")).toBe("crm_createDeal");
  expect(first("github")).toBe("gh_open_item");
  expect(first("hubspot")).toBe("crm_createDeal");
  // A word every object answers to is a word like any other.
  expect(first("constructor deal")).toBe("crm_createDeal");
});

test("a tool of an account that stopped working is never answered with the same tool of another account", () => {
  const tool = (name: string) => [name, named(name, "Reads posts.")] as const;
  const call = (name: string, names: string[]) => {
    const all = new Map(names.map(tool));
    const said = resolveCall([...all.values()], all, { name, input: {} });
    return "error" in said ? said.error : said.call.name;
  };
  const asked = call("photos_3_get_posts", ["photos_get_posts"]);
  expect(asked).not.toContain("The exact name is");
  expect(asked).toBe(
    "Unknown tool photos_3_get_posts. photos_get_posts is the same tool of another account: never use it in this one's place unless that account is the one asked for.",
  );
  expect(call("photos_get_posts", ["photos_2_get_posts", "photos_4_get_posts"])).toContain(
    "photos_2_get_posts, photos_4_get_posts are the same tool of other accounts",
  );
  // A word that isn't an account's number is still a slip put right.
  expect(call("photos_get_posts", ["photos_app_get_posts"])).toContain("The exact name is photos_app_get_posts.");
});
