import { afterEach, expect, test } from "bun:test";
import {
  addChannelMember,
  createAgent,
  createFindAgentToolSource,
  drainOutbox,
  FIND_AGENT_TOOL,
  insertMessage,
  isParallelReadCall,
  postPersonMessage,
  startOrJoinRun,
  type ToolDefinition,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const readTool = (name: string, execute: () => Promise<{ content: string }>): ToolDefinition => ({
  name,
  description: `Read ${name}`,
  scope: "context:read",
  inputSchema: { type: "object", properties: {} },
  execute: async () => execute(),
});

const writeTool = (name: string): ToolDefinition => ({
  name,
  description: `Write ${name}`,
  scope: "context:write",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ content: `${name}: ok` }),
});

test("independent read-only tool calls of one turn run together and keep result order", async () => {
  let active = 0;
  let maxActive = 0;
  let started = 0;
  const bothStarted = Promise.withResolvers<void>();
  const tool = (name: string) =>
    readTool(name, async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      started++;
      if (started === 2) bothStarted.resolve();
      // If the two calls run in series this times out, maxActive stays 1, and the test fails.
      await Promise.race([bothStarted.promise, Bun.sleep(1_500)]);
      active--;
      return { content: `${name}: ok` };
    });
  const source = {
    name: "reads",
    tools: async () => [tool("look_one"), tool("look_two"), writeTool("save_one")],
  };
  f = await setup({
    toolSources: [source],
    judge: (kind) => (kind === "follow_through" ? "done" : undefined),
    reply: (_request, call) =>
      call === 1
        ? {
            chunks: [],
            toolUses: [
              { name: "look_one", input: {} },
              { name: "look_two", input: {} },
            ],
          }
        : { chunks: ["Li os dois."] },
  });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev lê os dois",
  });
  await drainOutbox(f.db, f.handlers);

  expect(maxActive).toBe(2);
  const results =
    f.provider.calls
      .at(-1)
      ?.request.messages.flatMap((m) =>
        typeof m.content === "string" ? [] : m.content.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])),
      ) ?? [];
  expect(results).toEqual(["look_one: ok", "look_two: ok"]);
});

test("writes and sensitive tools are never classified as parallel reads", () => {
  const read = readTool("look", async () => ({ content: "ok" }));
  const write = writeTool("save");
  expect(isParallelReadCall([read, write], { name: "look", input: {} })).toBe(true);
  expect(isParallelReadCall([read, write], { name: "save", input: {} })).toBe(false);
  expect(isParallelReadCall([{ ...read, sensitive: true }], { name: "look", input: {} })).toBe(false);
});

test("a greeting skips the turn-end judge, while work still asks it", async () => {
  const judged: string[] = [];
  f = await setup({
    judge: (kind) => {
      judged.push(String(kind));
      return kind === "follow_through" ? "done" : undefined;
    },
    reply: () => ({ chunks: ["Oi! Tudo certo por aqui."] }),
  });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev oi",
  });
  await drainOutbox(f.db, f.handlers);
  expect(judged).not.toContain("follow_through");

  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev me manda o relatório de vendas",
  });
  await drainOutbox(f.db, f.handlers);
  expect(judged).toContain("follow_through");
});

test("find_agent says who is in the current channel", async () => {
  f = await setup({ askAgent: true });
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, {
    agentId: (
      await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        {
          name: "Infra",
          handle: "infra",
          role: "Infrastructure",
          instructions: "Cuida do deploy.",
          credentialId: f.credential.id,
        },
        { model: "claude-sonnet-5-5" },
      )
    ).id,
  });
  await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    {
      name: "Finanças",
      handle: "financas",
      role: "Finance",
      instructions: "Cuida das notas.",
      credentialId: f.credential.id,
    },
    { model: "claude-sonnet-5-5" },
  );
  const msg = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: f.owner.id },
    body: "@dev quem está aqui?",
  });
  const started = await startOrJoinRun(f.db, msg, f.agent.id, "mention");
  const runId = started && "created" in started ? started.created.id : "";
  const ctx = {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId,
    channelId: f.general.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
  };
  const findTool = (await createFindAgentToolSource().tools(ctx)).find((t) => t.name === FIND_AGENT_TOOL);
  if (!findTool) throw new Error("expected find_agent tool");
  const out = await findTool.execute({}, ctx);
  expect(out.content).toMatch(/In this channel[^:]*: @infra\. Delegate in this channel only to its members\./);
  expect(out.content).toMatch(/@infra:[\s\S]*?In this channel: yes/);
  expect(out.content).toMatch(/@financas:[\s\S]*?In this channel: no/);
  const agentsData = (out.data as { agents?: Array<{ handle: string; inChannel?: boolean }> })?.agents;
  expect(agentsData?.find((a) => a.handle === "infra")?.inChannel).toBe(true);
  expect(agentsData?.find((a) => a.handle === "financas")?.inChannel).toBe(false);
});
