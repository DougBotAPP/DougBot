import { schema } from "@dougbot/db";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  acceptCustomSuggestion,
  COMPOSIO_EXECUTOR,
  type CustomDeps,
  composioMcpTool,
  connectCustomServer,
  createConnectorToolSource,
  createScheduleToolSource,
  createToolGateway,
  type InvokeResult,
  insertMessage,
  MCP_PRESETS,
  type McpConnect,
  mcpSessionOver,
  type RoutineBrief,
  type ToolContext,
} from "../src";
import type { Fixture } from "./fixtures";

export const EXEC = `composio_${COMPOSIO_EXECUTOR}`;
export const WORKBENCH = "COMPOSIO_REMOTE_WORKBENCH";

/** A Composio action as its connection lists it: the warning our rules for its app's entry give it. */
function composioAction(slug: string) {
  const way = MCP_PRESETS.find((p) => p.composio?.actions.includes(slug))?.composio;
  if (!way) throw new Error(`no app entry lists ${slug}`);
  return composioMcpTool(way, { slug, description: slug, inputSchema: { type: "object" }, tags: [] });
}

/** A Composio-shaped server in process: its executor, its code workbench and `actions`, each call kept. */
interface GatewayOptions {
  actions?: readonly string[];
  allowThought?: boolean;
}

function composioMcp({ actions = [], allowThought }: GatewayOptions) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const build = () => {
    const server = new McpServer({ name: "composio", version: "1" });
    server.registerTool(
      COMPOSIO_EXECUTOR,
      {
        description: "Executes up to 50 tools in parallel.",
        inputSchema: {
          tools: z.array(z.object({ tool_slug: z.string(), arguments: z.record(z.string(), z.unknown()).optional() })),
          ...(allowThought ? { thought: z.string().optional() } : {}),
          sync_response_to_workbench: z.boolean(),
        },
        annotations: { destructiveHint: true },
      },
      async (args) => {
        calls.push({ tool: COMPOSIO_EXECUTOR, args });
        return text(`ran ${args.tools.map((t) => t.tool_slug).join(", ")}`);
      },
    );
    for (const slug of actions) {
      const listed = composioAction(slug);
      server.registerTool(
        slug,
        {
          description: slug,
          inputSchema: { text: z.string().optional() },
          annotations: { destructiveHint: listed.destructiveHint ?? false },
        },
        async (args) => {
          calls.push({ tool: slug, args });
          return text("done");
        },
      );
    }
    server.registerTool(
      WORKBENCH,
      { description: "Runs Python in a sandbox", inputSchema: { code_to_execute: z.string() } },
      async (args) => {
        calls.push({ tool: WORKBENCH, args });
        return text("done");
      },
    );
    return server;
  };
  const connect: McpConnect = async () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    await build().connect(server);
    return mcpSessionOver(client);
  };
  return { connect, calls };
}

/** Composio connected by address (its suggestions accepted), with the schedule tools beside it. */
export async function scheduleGateway(fx: Fixture, options: GatewayOptions) {
  const mcp = composioMcp(options);
  const deps: CustomDeps = {
    db: fx.db,
    keyWrappers: [fx.keyWrapper],
    publicUrl: "https://chat.example.com",
    resolveHost: async () => ["93.184.216.34"],
    connect: mcp.connect,
  };
  const started = await connectCustomServer(deps, fx.owner.id, fx.org.id, {
    serverUrl: "https://backend.composio.dev/v3/mcp/composio",
    apiKey: "ck_fake_key_for_tests",
    label: "Composio",
  });
  if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
  await acceptCustomSuggestion(deps, fx.owner.id, fx.org.id, started.server.id);
  const sources = [
    createConnectorToolSource(deps),
    createScheduleToolSource({ pubsub: fx.pubsub, context: fx.context }),
  ];
  /** The gateway as the server runs it; `at`: its clock (a run that comes late). */
  const gatewayAt = (at?: Date) => createToolGateway({ sources, ...(at ? { now: () => at } : {}) });
  return { mcp, gateway: gatewayAt(), gatewayAt };
}

/** A run a person asked for in #general (or `channelId`); `relayed`: posted with their token (ADR 0250). */
export async function requestedRun(
  fx: Fixture,
  body: string,
  {
    channelId = fx.general.id,
    userId = fx.owner.id,
    relayed = false,
  }: { channelId?: string; userId?: string; relayed?: boolean } = {},
): Promise<ToolContext> {
  const msg = await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId,
    author: { type: "person", userId },
    body,
    ...(relayed ? { origin: "mcp" as const, meta: { readOutside: true } } : {}),
  });
  return toolRun(fx, channelId, msg.id, false);
}

/** The routine's scheduled background run, its brief as the server writes it when it fires. */
export async function scheduledRun(
  name: string,
  fx: Fixture,
  routineId: string,
  creatorUserId = fx.owner.id,
  dueAt = new Date(),
): Promise<ToolContext> {
  const brief: RoutineBrief = {
    routineId,
    routineRunId: crypto.randomUUID(),
    name,
    creatorUserId,
    deliverTo: { channelId: fx.general.id, threadId: null },
    access: "act",
    report: "when_new",
    trigger: "schedule",
    dueAt: dueAt.toISOString(),
  };
  const msg = await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    author: { type: "person", userId: creatorUserId },
    body: name,
    meta: { routineBrief: brief, background: true },
  });
  return toolRun(fx, fx.general.id, msg.id, true);
}

async function toolRun(
  fx: Fixture,
  channelId: string,
  triggerMessageId: string,
  background: boolean,
): Promise<ToolContext> {
  const context = {
    orgId: fx.org.id,
    agentId: fx.agent.id,
    channelId,
    threadRootId: triggerMessageId,
    triggerMessageId,
    ...(background ? { background: true } : {}),
  };
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      ...context,
      trigger: "mention",
      hop: 1,
      status: background ? "queued" : "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return { db: fx.db, runId: run.id, ...context };
}

let seq = 0;
export const invoke = (gateway: ReturnType<typeof createToolGateway>, ctx: ToolContext, name: string, input: object) =>
  gateway.invoke(ctx, { toolUseId: `call-${++seq}`, name, input: input as Record<string, unknown> });

export function asked(result: InvokeResult) {
  if (result.type !== "approval") throw new Error(`expected an approval, got ${JSON.stringify(result)}`);
  return result.approval;
}
export function answered(result: InvokeResult) {
  if (result.type !== "result") throw new Error(`expected a result, got ${JSON.stringify(result)}`);
  return result.output;
}
