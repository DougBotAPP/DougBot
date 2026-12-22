import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  ANSWER_TOOLS,
  createEmbeddedApprovalPortal,
  createJobHandlers,
  createPortalToolSource,
  createWebToolSource,
  describeCapabilities,
  directoryRole,
  drainOutbox,
  EVERY_TOOL,
  grantScopes,
  isStableTool,
  openPersonAgentDm,
  PAGE_TOOLS,
  postPersonMessage,
  presentTools,
  resolveCall,
  resolveDirectoryTool,
  type ToolContext,
  type ToolSource,
  withoutDirectories,
} from "../src";
import { type Fixture, SECRET, setup } from "./fixtures";
import { connectedComputer } from "./machine-fixtures";
import { everywhere } from "./portals";

let f: Fixture;
afterEach(async () => {
  await f?.machineHub?.stop();
  await f?.close();
});

const web = createWebToolSource();
const portal: ToolSource = {
  name: "approval-portal",
  tools(ctx) {
    const clients = { publicUrl: "https://workspace.example", secret: SECRET };
    const own = createEmbeddedApprovalPortal({ ...clients, db: f.db, orgId: f.org.id, blobs: f.platformBlobs });
    return createPortalToolSource({ portal: everywhere(own), artifacts: f.artifactDeps, clients }).tools(ctx);
  },
};

test("0e01fefed7: every subset of portal tools stays reachable without entering the stable page prefix", async () => {
  f = await setup();
  const ctx = {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: f.general.id,
    runId: crypto.randomUUID(),
  } as ToolContext;
  const pages = (await web.tools(ctx)).filter(isStableTool);
  expect(pages.map((t) => t.name)).toContain("web_fetch");
  const all = await portal.tools(ctx);
  expect(all).toHaveLength(11);
  for (const t of all) {
    expect(isStableTool(t)).toBe(false);
    for (const same of [
      { ...t, connectionId: "other" },
      { ...t, scope: "context:read" },
    ])
      expect(presentTools([same], undefined, [PAGE_TOOLS])).toEqual([same]);
  }
  for (let mask = 0; mask < 2 ** all.length; mask++) {
    const selected = all.filter((_, i) => mask & (1 << i));
    const granted = [...pages, ...selected];
    const shown = presentTools(granted, undefined, JSON.parse(JSON.stringify([PAGE_TOOLS])));
    expect(shown.slice(0, pages.length)).toEqual(pages);
    expect(shown.slice(pages.length).map((t) => t.name)).toEqual(mask ? ["find_tools", "use_tool"] : []);
    expect(withoutDirectories(shown)).toEqual(granted);
    const role = directoryRole(shown.at(-1));
    for (const t of all) expect(role && resolveDirectoryTool(role, t.name)).toBe(selected.includes(t) ? t : undefined);
    for (const loaded of [[], [ANSWER_TOOLS], [PAGE_TOOLS, ""]])
      expect(presentTools(granted, undefined, loaded)).toEqual(granted);
  }
});

test("2aaf2d1dce, 65b91820b5: exact names outrank loaded alternatives and carry the required input and approval", async () => {
  f = await setup();
  const ctx = {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: f.general.id,
    runId: crypto.randomUUID(),
  } as ToolContext;
  const all = await portal.tools(ctx);
  const tools = [...(await web.tools(ctx)), ...all];
  const names = new Map(tools.map((t) => [t.name, t]));
  for (const groups of [[PAGE_TOOLS], [EVERY_TOOL]]) {
    const shown = presentTools(tools, undefined, groups);
    const find = shown.find((t) => t.name === "find_tools");
    if (!find) throw Error("missing discovery");
    if (!groups.includes(EVERY_TOOL))
      expect(describeCapabilities(shown, [], false, { answering: true })).toContain("Approval portal");
    for (const t of all) {
      const { content } = await find.execute({ query: t.name, limit: 2 }, ctx);
      expect(content.match(/^- ([\w-]+)/m)?.[1]).toBe(t.name);
      const required = t.inputSchema.required;
      expect(content).toContain(required ? `input: {"required":${JSON.stringify(required)}` : "input: {");
      if (t.sensitive && !groups.includes(EVERY_TOOL)) expect(content).toContain("asks a person's approval");
      for (const prefix of ["", "default_api:", "mcp__agentes__"]) {
        const resolved = resolveCall(shown, names, {
          name: `${prefix}use_tool`,
          input: { tool: t.name, arguments: {} },
        });
        expect("call" in resolved && resolved.call.name).toBe(t.name);
      }
    }
  }
});

test("an explicit page read with or without a judge gets one focused instruction and keeps the full safety policy", async () => {
  f = await setup({
    toolsOnDemand: true,
    toolSources: [web, portal],
    contextTools: true,
    chatTools: true,
    askUser: true,
    askAgent: true,
    workTools: true,
    mediaTools: true,
    react: true,
    artifactTools: true,
    blockTools: true,
    followUps: true,
    sayNow: true,
    permissionTools: true,
    reply: () => ({ chunks: ["Sem informação."] }),
  });
  const body = "@dev Read https://www.postgresql.org/docs/current/limits.html. What is the limit in bytes? Quote it.";
  for (const judge of [true, false]) {
    const context = { ...f.context };
    if (!judge) delete context.judge;
    const handlers = createJobHandlers({ ...f.jobDeps, context });
    for (const suffix of ["", " Consulte o portal do cliente.", " Crie uma tarefa."]) {
      const msg = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: body + suffix });
      await drainOutbox(f.db, handlers);
      const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
      const tags = (run?.transcript as { toolGroups?: string[] })?.toolGroups ?? [];
      const req = f.provider.calls.at(-1)?.request;
      const names = req?.tools?.map((t) => t.name) ?? [];
      const system = systemText(req?.system ?? "");
      expect(names).toContain("web_fetch");
      expect(names.includes("portal_board")).toBe(Boolean(suffix));
      expect(tags.includes(PAGE_TOOLS)).toBe(!suffix);
      expect(system.includes("independent reads together")).toBe(!suffix);
      expect(system.includes("exact wording")).toBe(!suffix);
      expect(system).toContain("# Security & data");
      expect(system).toContain("# Approvals");
    }
  }
});

test("587cc16f32: file tools remain searchable on page questions, and explicit groups and calculation stay direct", async () => {
  f = await setup({ machines: true, artifactTools: true, toolSources: [web] });
  await connectedComputer(f);
  const { db, org, agent, general, owner } = f;
  await grantScopes(db, org.id, agent.id, [
    { connectionId: null, scope: "sandbox:run" },
    { connectionId: null, scope: "drive:write" },
  ]);
  const message = await postPersonMessage(f, owner.id, org.id, general.id, {
    body: "@dev Read https://www.postgresql.org/docs/current/limits.html. What is the limit in bytes?",
  });
  const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, message.id));
  if (!run || !f.tools) throw Error("missing run");
  const ctx = {
    db,
    orgId: org.id,
    agentId: agent.id,
    runId: run.id,
    channelId: general.id,
    threadRootId: message.id,
    triggerMessageId: message.id,
    replyInThread: run.replyInThread,
  };
  const tools = await f.tools.granted(ctx);
  const core = tools.filter((t) => ["web_fetch", "run_code"].includes(t.name));
  const files = tools.filter((t) => ["read_file", "write_file", "list_files", "create_artifact"].includes(t.name));
  expect(core).toHaveLength(2);
  expect(files).toHaveLength(4);
  expect(files.some(isStableTool)).toBe(false);
  for (const mask of Array.from({ length: 1 << files.length }, (_, i) => i)) {
    const selected = files.filter((_, i) => mask & (1 << i));
    const held = [...core, ...selected];
    for (const loaded of [[], ["drive"], ["sandbox"], ["drive", "sandbox"]]) {
      const groups = [PAGE_TOOLS, ...loaded];
      const shown = presentTools(held, undefined, groups);
      expect(shown.slice(0, core.length)).toEqual(core);
      const restored = withoutDirectories(shown);
      expect(restored).toHaveLength(held.length);
      for (const t of selected) {
        expect(restored.find((r) => r.name === t.name)).toBe(t);
        expect(shown.includes(t)).toBe(loaded.includes(t.scope.split(":")[0] ?? ""));
      }
    }
    for (const mode of [[], [ANSWER_TOOLS], [EVERY_TOOL]])
      for (const t of held) expect(presentTools(held, undefined, mode)).toContain(t);
  }
  for (const t of files) {
    for (const same of [
      { ...t, connectionId: "other" },
      { ...t, scope: "context:read" },
    ])
      expect(presentTools([same], undefined, [PAGE_TOOLS])).toEqual([same]);
  }
});

test("52d83ed5ee 0a88401da5: tell the agent when the draft has a code check without changing its tools", async () => {
  f = await setup({
    toolsOnDemand: true,
    machines: true,
    toolSources: [web, portal],
    contextTools: true,
    chatTools: true,
    reply: () => ({ chunks: ["Sem informação."] }),
  });
  const { db, agent, owner, org } = f;
  await connectedComputer(f);
  const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
  const first = "Read https://www.postgresql.org/docs/current/limits.html. How many bytes? ";
  const format = " Use this exact format size=integer count=integer total=integer. Cite the source.";
  let tools: string[] | undefined;
  for (const [command, check] of [
    ["Compute size times count.", true],
    ["Do not compute size times count.", false],
    ["Subtract size from count.", true],
    ["Compute other plus count.", false],
    ["Compute size minus count. Calculate count plus size.", false],
    ["Calcule count mais size.", true],
  ] as const) {
    const body = first + command + format;
    await postPersonMessage(f, owner.id, org.id, dm.id, { body });
    await drainOutbox(db, f.handlers);
    const req = f.provider.calls.at(-1)?.request;
    const system = systemText(req?.system ?? "");
    const listed = req?.tools?.map((t) => t.name) ?? [];
    expect(system.includes("check this integer row in code"), command).toBe(check);
    expect(system).toContain("# Approvals");
    expect(system).toContain("# Security & data");
    expect(listed).toContain("run_code");
    expect(listed).toContain("web_fetch");
    tools ??= listed;
    expect(listed).toEqual(tools);
  }
});

test("587cc16f32 ff138de6ef: a page read without a computer keeps commands discoverable with their approval", async () => {
  f = await setup({
    machines: true,
    toolsOnDemand: true,
    toolSources: [web, portal],
    contextTools: true,
    chatTools: true,
    workTools: true,
    artifactTools: true,
    mediaTools: true,
    permissionTools: true,
    reply: () => ({ chunks: ["Sem informação."] }),
  });
  const { db, agent, owner, org } = f;
  await grantScopes(db, org.id, agent.id, [{ connectionId: null, scope: "sandbox:run" }]);
  const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
  const msg = await postPersonMessage(f, owner.id, org.id, dm.id, {
    body: "Read https://www.postgresql.org/docs/current/limits.html. How many bytes? Compute size times count. Use size=integer count=integer total=integer.",
  });
  await drainOutbox(db, f.handlers);
  const req = f.provider.calls.at(-1)?.request;
  const listed = req?.tools?.map((t) => t.name) ?? [];
  expect(systemText(req?.system ?? "")).toContain("independent reads together");
  expect(listed).toContain("web_fetch");
  expect(listed).not.toContain("run_code");
  expect(listed).toContain("find_tools");
  expect(listed).toContain("use_tool");
  expect(systemText(req?.system ?? "")).toContain("# Approvals");
  const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
  if (!run || !f.tools) throw Error("missing run");
  const ctx = {
    db,
    orgId: org.id,
    agentId: agent.id,
    channelId: dm.id,
    runId: run.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
    replyInThread: run.replyInThread,
  };
  const tools = await f.tools.granted(ctx);
  const command = tools.find((t) => t.name === "run_code");
  if (!command) throw Error("missing command");
  for (const sensitive of [false, true]) {
    const tool = { ...command, sensitive };
    const shown = presentTools([tool], undefined, [PAGE_TOOLS]);
    expect(shown.map((t) => t.name)).toEqual(["find_tools", "use_tool"]);
    expect(withoutDirectories(shown)[0]).toBe(tool);
    const found = await shown[0]?.execute({ query: "run_code" }, ctx);
    expect(found?.content).toContain("run_code");
    expect(found?.content.includes("asks a person's approval")).toBe(sensitive);
    const call = resolveCall(shown, new Map([[tool.name, tool]]), {
      name: "use_tool",
      input: { tool: "run_code", arguments: {} },
    });
    expect("call" in call && call.call.name).toBe("run_code");
    for (const groups of [undefined, [], [ANSWER_TOOLS], [EVERY_TOOL], [PAGE_TOOLS, "sandbox"]])
      expect(presentTools([tool], undefined, groups)).toContain(tool);
    for (const same of [
      { ...tool, connectionId: "other" },
      { ...tool, scope: "context:read" },
    ])
      expect(presentTools([same], undefined, [PAGE_TOOLS])).toEqual([same]);
  }
});
