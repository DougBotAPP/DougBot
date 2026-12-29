import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  type BrainTool,
  bridgeToolsFor,
  catalogList,
  createAgent,
  DIRECT_TOOLS,
  DISCOVERY_TOOLS,
  describeTools,
  drainOutbox,
  insertMessage,
  invokeToolForRun,
  openAgentDm,
  postPersonMessage,
  searchAnswer,
  searchTools,
  unwrapToolCall,
  withToolGroup,
} from "../src";
import { setupEach } from "./fixtures";

/** Few direct tools, the rest behind `tool_call` (docs/adr/doug-0068-agent-as-cli-session.md §4). */

const setup = setupEach(afterEach);

const tool = (name: string, description: string): BrainTool => ({
  name,
  description,
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
});
const ALL = [
  tool("say_now", "Say one line now."),
  tool("github_create_issue", "Create an issue in a GitHub repository. Needs the repo."),
  tool("drive_search", "Search the Drive for files."),
  tool("web_search", "Search the web."),
];

test("the catalog: direct tools and the discovery tools; search ranks names first; describe and call check names", () => {
  const listed = catalogList(ALL).map((t) => t.name);
  expect(listed).toEqual(["say_now", "web_search", "edit_instructions", "tool_search", "tool_describe", "tool_call"]);
  // The same words whatever the run has: they come before all a provider caches (doug-0068 addendum 2026-12-24 (2)).
  const grouped = [
    withToolGroup(tool("github_create_issue", "Create an issue."), "GitHub"),
    withToolGroup(tool("github_merge", "Merge a pull request."), "GitHub"),
    withToolGroup(tool("drive_search", "Search the Drive for files."), "Files (Drive)"),
    ...ALL.filter((t) => DIRECT_TOOLS.has(t.name)),
  ];
  const search = (all: BrainTool[], deferred = false) =>
    catalogList(all, deferred).find((t) => t.name === "tool_search");
  expect(search(grouped)?.description).toContain('Reaches everything "# What you can do" names');
  expect(search(ALL)).toEqual(search(grouped));
  expect(search(grouped.slice(2), true)).toEqual(search(grouped));
  // A group's name finds its tools.
  expect(searchTools(grouped, { query: "github" }).map((t) => t.name)).toEqual(["github_create_issue", "github_merge"]);
  expect(searchTools(grouped, { query: "drive" }).map((t) => t.name)).toContain("drive_search");
  // Nothing to hide: the list as it is.
  expect(catalogList([ALL[0] as BrainTool]).map((t) => t.name)).toEqual(["say_now", "edit_instructions"]);

  const found = searchTools(ALL, { query: "search drive files" });
  expect(found[0]).toMatchObject({ name: "drive_search", inputSchema: expect.any(Object) });
  expect(found.map((t) => t.name)).toContain("web_search");
  expect(searchTools(ALL, { queries: ["tool_call"] })).toEqual([]);

  // Visual/browser, skill file/script, and Drive read/import tools stay direct.
  for (const name of [
    "image_search",
    "browser_open",
    "browser_do",
    "browser_read",
    "browser_screenshot",
    "web_task",
    "person_browser_read",
    "person_browser_do",
    "read_skill_file",
    "run_skill_script",
    "import_file",
  ]) {
    expect(DIRECT_TOOLS.has(name)).toBe(true);
  }
  const video = ["analyze_reference_video", "check_video_edit"].map((name) => tool(name, "Measure video."));
  const catalog = catalogList(video).map((t) => t.name);
  expect(catalog).toContain("tool_call");
  for (const t of video) {
    expect(catalog).not.toContain(t.name);
    expect(searchTools(video, { query: t.name })).toEqual([{ ...t }]);
    expect(describeTools(video, { name: t.name })).toEqual([{ ...t }]);
  }
  const extraCatalog = [
    ...ALL,
    tool("image_search", "Find web pictures (photos, illustrations, logos)."),
    tool("show_strategy", "Show the current client strategy."),
    tool("browser_screenshot", "Take a screenshot of the current browser page."),
  ];
  for (const query of ["estratégia", "estratégias", "verba", "orçamento"]) {
    expect(searchTools(extraCatalog, { query })[0]?.name).toBe("show_strategy");
  }
  expect(searchTools(extraCatalog, { query: "buscar imagem" }).map((t) => t.name)).toContain("image_search");
  expect(searchTools(extraCatalog, { query: "subir arquivo" }).map((t) => t.name)).toContain("drive_search");
  expect(searchTools(extraCatalog, { query: "captura tela navegador" }).map((t) => t.name)).toContain(
    "browser_screenshot",
  );

  expect(describeTools(ALL, { names: ["web_search", "nope"] })).toEqual([
    { name: "web_search", description: "Search the web.", inputSchema: expect.any(Object) },
    { name: "nope", error: "Not a tool of this run. Use tool_search." },
  ]);
  expect(unwrapToolCall({ name: "web_search", arguments: { q: "x" } })).toEqual({
    ok: true,
    name: "web_search",
    input: { q: "x" },
  });
  expect(unwrapToolCall({ name: "tool_call" }).ok).toBe(false);
  expect(unwrapToolCall({ name: "web_search", arguments: [1] }).ok).toBe(false);
});

test("a specific task leaves space for alternatives on a shorter search, even after access changes", () => {
  const routes = Array.from({ length: 10 }, (_, n) =>
    tool(`fleet_list_vehicle_routes_${n}`, "List vehicle routes for the fleet."),
  );
  const maps = [
    tool("city_search_address", "Search for a street address in the city."),
    tool("country_search_address", "Search for a street address in the country."),
  ];
  for (const available of [maps, maps.slice(1), []]) {
    const queries = ["list fleet vehicle routes", "buscar endereço"];
    const found = searchTools([...routes, ...available], { queries, limit: 4 });
    expect(found.filter((t) => String(t.name).endsWith("_address")).map((t) => t.name)).toEqual(
      available.map((t) => t.name),
    );
    if (available.length) expect(found[1]?.inputSchema).toBe(available[0]?.inputSchema);
    expect(found[2]?.inputSchema).toBeUndefined();
    expect(found[3]?.inputSchema).toBeUndefined();
  }
});

test("a search in Portuguese for a group's conversation finds the WhatsApp tools first", () => {
  const connected = "The workspace's WhatsApp numbers are already connected here, through its own gateway.";
  const all = [
    ...ALL,
    tool(
      "whatsapp_conversations",
      `List the latest conversations on the workspace's WhatsApp numbers you may see: who, the last message. ${connected} Read one with whatsapp_read.`,
    ),
    tool(
      "whatsapp_read",
      `Read one WhatsApp conversation (its id from whatsapp_conversations): its latest messages, who wrote each. ${connected}`,
    ),
    tool(
      "list_artifacts",
      "List Drive files you can see, newest first, with where each came from (#channel, DM, Drive), its folder and who made it. By default it includes the conversations (DMs, private channels) you share with the person who asked.",
    ),
  ];
  // "grupo" said nothing before: the Drive's list came first and the agent said it had no WhatsApp.
  const names = searchTools(all, { query: "ler conversa grupo" }).map((t) => t.name);
  expect(names[0]).toStartWith("whatsapp_");
});

test("questions leave the authoring schemas in discovery and retain priority, mail and permission tools", () => {
  const all = [
    tool("permission_prompt", "Ask about a command"),
    tool("mail_example_search", "Search mail"),
    tool("search_context", "Read the conversation"),
    tool("create_artifact", "Create a document"),
    { ...tool("refresh_widget", "Refresh"), upFront: true },
  ];
  const small = catalogList(all, false, true);
  const names = small.map((t) => t.name);
  for (const t of all) if (t.name !== "create_artifact") expect(names).toContain(t.name);
  expect(names).not.toContain("create_artifact");
  expect(names).toContain("tool_search");
  expect(catalogList(all).map((t) => t.name)).toContain("create_artifact");
});

test("on: the bridge lists the catalog; tool_call runs the inner tool through the gateway, recorded as that tool", async () => {
  const f = await setup({ artifactTools: true, chatTools: true });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
  await drainOutbox(f.db, f.handlers);
  const [run] = await f.db.select().from(schema.agentRuns);
  if (!run) throw new Error("no run");
  const id = { orgId: f.org.id, agentId: f.agent.id, runId: run.id, machineId: "" };
  const deps = { db: f.db, pubsub: f.pubsub, tools: f.tools };

  const every = await bridgeToolsFor(deps, id);
  await f.db.update(schema.agents).set({ cliSession: true }).where(eq(schema.agents.id, f.agent.id));
  const listed = await bridgeToolsFor(deps, id);
  expect(listed.map((t) => t.name)).toContain("read_artifact");
  expect(listed.length).toBeLessThan(every.length);
  for (const t of listed) expect(DIRECT_TOOLS.has(t.name) || DISCOVERY_TOOLS.has(t.name) || t.upFront).toBeTruthy();
  expect(listed.length).toBeLessThanOrEqual(25);
  // Delivery up front (doug-0068 addendum 2026-12-01): upload_file is listed whenever the run has it.
  if (every.some((t) => t.name === "upload_file")) expect(listed.map((t) => t.name)).toContain("upload_file");

  await f.db
    .update(schema.agentRuns)
    .set({ transcript: { ...(run.transcript as object), answerCatalog: true } })
    .where(eq(schema.agentRuns.id, run.id));
  const answering = await bridgeToolsFor(deps, id);
  expect(answering.map((t) => t.name)).not.toContain("create_artifact");
  expect(answering.map((t) => t.name)).toContain("read_artifact");
  expect(answering.map((t) => t.name)).not.toContain("edit_instructions");
  const original = listed.find((t) => t.name === "read_artifact");
  const short = answering.find((t) => t.name === "read_artifact");
  expect(short?.description.length).toBeLessThan(original?.description.length ?? 0);
  expect(short?.inputSchema).toEqual(original?.inputSchema);
  const expanded = await invokeToolForRun(deps, id, {
    id: "describe",
    name: "tool_describe",
    input: { names: ["read_artifact", "edit_instructions"] },
  });
  const [read, edit] = JSON.parse(expanded.result.content);
  expect(read.description).toBe(original?.description);
  expect(edit.inputSchema).toEqual(listed.find((t) => t.name === "edit_instructions")?.inputSchema);
  const search = await invokeToolForRun(deps, id, { id: "s1", name: "tool_search", input: { query: "artifact" } });
  expect(search.result.isError).toBeFalsy();
  expect(JSON.parse(search.result.content).map((t: { name: string }) => t.name)).toContain("create_artifact");

  const statements = await statementsDuring(async () => {
    const made = await invokeToolForRun(deps, id, {
      id: "c1",
      name: "tool_call",
      input: {
        name: "use_tool",
        arguments: { tool: "create_artifact", arguments: { title: "Notas", kind: "document", markdown: "# Oi" } },
      },
    });
    expect(made.result.isError).toBeFalsy();
  });
  const locate = statements.filter(
    (s) => s.includes('from "agent_runs" left join "messages"') && s.includes("jsonb_build_object"),
  );
  expect(locate).toHaveLength(1);
  expect(await f.db.select().from(schema.artifacts)).toHaveLength(1);
  const steps = (await f.db.select().from(schema.agentRunSteps)).filter((s) => s.kind === "tool_result");
  expect(steps.map((s) => (s.data as { name: string }).name)).toContain("create_artifact");

  const loop = await invokeToolForRun(deps, id, { id: "c2", name: "tool_call", input: { name: "tool_call" } });
  expect(loop).toMatchObject({ result: { isError: true }, code: "tool.invalid_input" });
  let nested: Record<string, unknown> = {
    tool: "create_artifact",
    arguments: { title: "Duplicate", kind: "document", markdown: "# Hi" },
  };
  for (let i = 0; i < 5; i++) nested = { tool: "use_tool", arguments: nested };
  const tooDeep = await invokeToolForRun(deps, id, { id: "c3", name: "tool_call", input: nested });
  expect(tooDeep).toMatchObject({ result: { isError: true }, code: "tool.invalid_input" });
  expect(await f.db.select().from(schema.artifacts)).toHaveLength(1);
});

test("page totals on a zero-argument read stay on the wrapper, including in the recorded call", async () => {
  const name = "inventory_list";
  const received: Record<string, unknown>[] = [];
  const f = await setup({
    contextTools: true,
    toolSources: [
      {
        name: "warehouse",
        tools: async () => [
          {
            name,
            external: true,
            description: "List available stock",
            scope: "context:read",
            inputSchema: {
              type: "object",
              properties: { pageTotals: { type: "boolean" } },
              additionalProperties: false,
            },
            execute: async (args) => {
              received.push(args);
              return { content: JSON.stringify(Array.from({ length: 60 }, () => ({ quantity: 3 }))) };
            },
          },
        ],
      },
    ],
  });
  await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
  await drainOutbox(f.db, f.handlers);
  const [run] = await f.db.select().from(schema.agentRuns);
  if (!run) throw new Error("no run");
  await f.db.update(schema.agents).set({ cliSession: true }).where(eq(schema.agents.id, f.agent.id));
  const id = { orgId: f.org.id, agentId: f.agent.id, runId: run.id, machineId: "" };
  const call = (input: Record<string, unknown>) =>
    invokeToolForRun(f.jobDeps, id, { id: crypto.randomUUID(), name: "tool_call", input });
  expect((await call({ name, pageTotals: true })).result.content).toContain('"pageSums":{"quantity":"180"}');
  expect((await call({ name, arguments: { pageTotals: true } })).result.content).not.toContain("pageSums");
  expect(received).toEqual([{}, { pageTotals: true }]);
  const steps = await f.db
    .select()
    .from(schema.agentRunSteps)
    .where(eq(schema.agentRunSteps.kind, "tool_call"))
    .orderBy(schema.agentRunSteps.seq);
  expect(steps.map((s) => (s.data as { input: unknown }).input)).toEqual(received);
  expect(unwrapToolCall({ name, pageTotals: false })).toEqual({ ok: true, name, input: {} });
  expect(unwrapToolCall({ name, args: { pageTotals: false }, pageTotals: true })).toEqual({
    ok: true,
    name,
    input: { pageTotals: false },
  });
});

test("an incidental large search match stays discoverable without filling the transcript", () => {
  const all = [
    tool("video_list", "List videos."),
    {
      ...tool("video_review", "Review videos."),
      inputSchema: {
        type: "object",
        properties: { timeline: { type: "string", minLength: 1, description: "step ".repeat(600) } },
        required: ["timeline"],
      },
    },
  ];
  const matches = searchAnswer(all, { query: "video" }) as Record<string, unknown>[];
  expect(matches[0]).toMatchObject({ name: "video_list", inputSchema: expect.any(Object) });
  expect(matches[1]).toMatchObject({ name: "video_review", schemaHint: expect.stringContaining("tool_describe") });
  expect(matches[1]?.inputSchema).toBeUndefined();
  const exact = searchAnswer(all, { queries: ["video_list", "mcp__agentes__video_review"] }) as Record<
    string,
    unknown
  >[];
  expect(exact[1]?.inputSchema).toMatchObject({ required: ["timeline"] });
  expect(exact[1]?.inputSchema).toBe(all[1]?.inputSchema);
  expect(describeTools(all, { name: "video_review" })[0]?.inputSchema).toBe(all[1]?.inputSchema);
});

test("in a private agents' DM, bridgeToolsFor and tool_search omit tools that always refuse there", async () => {
  f = await setup({ sayNow: true, chatTools: true });
  const peer = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "QA", handle: "qa", role: "QA", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  const agentsDm = await openAgentDm(f.db, f.org.id, f.agent.id, peer.id);
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: agentsDm.id,
    author: { type: "agent", agentId: peer.id, runId: null, hop: 0, stretchId: null },
    body: "Qual o status do PR?",
  });
  const [dmRun] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: agentsDm.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "dm",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!dmRun) throw new Error("no dmRun");

  await f.db.update(schema.agents).set({ cliSession: true }).where(eq(schema.agents.id, f.agent.id));
  const deps = { db: f.db, pubsub: f.pubsub, tools: f.tools };
  const dmId = { orgId: f.org.id, agentId: f.agent.id, runId: dmRun.id, machineId: "" };

  const dmListed = (await bridgeToolsFor(deps, dmId)).map((t) => t.name);
  for (const hidden of ["say_now", "work_in_background", "post_update", "follow_up", "cancel_follow_up"]) {
    expect(dmListed).not.toContain(hidden);
  }
  const search = await invokeToolForRun(deps, dmId, {
    id: "s-dm",
    name: "tool_search",
    input: { queries: ["say_now", "work_in_background", "post_update", "follow_up"] },
  });
  const foundNames = (JSON.parse(search.result.content) as { name?: string }[]).map((x) => x.name);
  for (const hidden of ["say_now", "work_in_background", "post_update", "follow_up", "cancel_follow_up"]) {
    expect(foundNames).not.toContain(hidden);
  }

  // In a person channel, say_now stays listed as before.
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
  await drainOutbox(f.db, f.handlers);
  const runs = await f.db.select().from(schema.agentRuns);
  const chRun = runs.find((r) => r.channelId === f.general.id);
  if (!chRun) throw new Error("no chRun");
  const chListed = (
    await bridgeToolsFor(deps, { orgId: f.org.id, agentId: f.agent.id, runId: chRun.id, machineId: "" })
  ).map((t) => t.name);
  expect(chListed).toContain("say_now");
});
