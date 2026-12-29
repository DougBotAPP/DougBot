import {
  AGENT_CONDUCT_POLICY,
  approvalsLine,
  type BrainTool,
  brainToolOf,
  catalogList,
  chatFormatBlock,
  contextSections,
  createBrowserToolSource,
  createVaultToolSource,
  createWebToolSource,
  DELIVERY_RULE,
  describeCapabilities,
  discoveryTools,
  FOLLOW_THROUGH,
  grantScopes,
  leanSystem,
  mcpListing,
  RIGHT_HAND_RESOLVE,
  securityAndDataBlock,
  T3_CODER_PLAYBOOK,
  type ToolContext,
  toolGroupLabel,
  validateJson,
  withToolGroup,
} from "@dougbot/engine";
import type { ModelMessage, ModelRequest, ToolSpec } from "@dougbot/providers";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { type Fixture, setup } from "../../test/fixtures";
import { fakeConnectorSource } from "../behavior-fakes";
import { matchesCall } from "./grader";
import native from "./native-tools.json";
import type { HarnessEvalCase } from "./schema";

export function setupHarness() {
  return setup({
    askAgent: true,
    askUser: true,
    contextTools: true,
    chatTools: true,
    artifactTools: true,
    sayNow: true,
    react: true,
    permissionTools: true,
    skillTools: true,
    issueTools: true,
    followUps: true,
    workTools: true,
    machines: true,
    toolSources: [createWebToolSource({})],
  });
}

/** Read the real sources once. Only definitions cross into the model loop. */
export async function readCatalog(f: Fixture) {
  if (!f.tools || !f.machineHub) throw new Error("Missing harness sources");
  const ctx: ToolContext = {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: f.general.id,
    threadRootId: "",
    runId: crypto.randomUUID(),
    triggerMessageId: crypto.randomUUID(),
  };
  const shared = await f.tools.granted(ctx);
  await grantScopes(f.db, f.org.id, f.agent.id, [
    { connectionId: null, scope: "sandbox:run" },
    { connectionId: null, scope: "issues:write" },
  ]);
  const computer = await f.tools.granted(ctx);
  // The browser's base definitions are available before binding any real device.
  const browser = await createBrowserToolSource({ machines: { hub: f.machineHub } }).tools(ctx);
  const vault = await createVaultToolSource({
    db: f.db,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    sources: {},
  }).tools(ctx);
  const connectors = [];
  for (const id of ["mail", "railway", "github"] as const) {
    for (const tool of await fakeConnectorSource(id, {}).source.tools(ctx)) {
      // This is a connected app, distinct from DougBot's first-party mail_<slug> shortcuts.
      const label = id === "mail" ? "Acme Inbox" : id;
      connectors.push({
        ...tool,
        name: tool.name.replace("mail_suporte_", "acme_inbox_"),
        description: tool.description.replace("suporte@feiraboa.example", "support@acme.example"),
        connectionId: id,
        connectorLabel: label,
      });
    }
  }
  return { shared: [...shared, ...connectors], computer: [...computer, ...browser, ...vault, ...connectors] };
}
export type Catalog = Awaited<ReturnType<typeof readCatalog>>;

const spec = ({ name, description, inputSchema }: BrainTool): ToolSpec => ({ name, description, inputSchema });
export function buildWorld(c: HarnessEvalCase, catalog: Catalog, model: string) {
  const { world, priorTurns, prompt, nativeTools } = c.setup;
  const noComputer = c.profile === "no-computer";
  const held = noComputer ? catalog.shared : catalog.computer;
  const all = held.map((t) => withToolGroup({ ...brainToolOf(t), upFront: t.upFront }, toolGroupLabel(t)));
  const listed = mcpListing(catalogList(all)).map(spec);
  const direct = [...(noComputer || nativeTools === "none" ? [] : native), ...listed];
  const names = new Set(direct.map((t) => t.name));
  const deferred = all.filter((t) => !names.has(t.name));
  const discovery = new Set(discoveryTools().map((t) => t.name));
  if (names.size !== direct.length || [...discovery].some((n) => !names.has(n)))
    throw new Error("Invalid bridge listing");
  // Enforce original bounds even when the MCP listing omits them.
  const tools = new Map([...direct, ...all].map((t) => [t.name, t]));
  const builtIn = (name: string) => discovery.has(name) || name === "say_now";
  for (const [name, mock] of Object.entries(c.setup.mocks)) {
    const t = tools.get(name);
    if (!t || builtIn(name)) throw new Error(`${c.id}: invalid mock ${name}`);
    const errors = validateJson(t.inputSchema, mock.input);
    if (errors.length) throw new Error(`${c.id}: ${name} ${errors.join(", ")}`);
  }
  for (const pattern of [...c.expect.calls, ...c.expect.order, ...c.expect.callsMustNot]) {
    const name = typeof pattern === "string" ? pattern : pattern.name;
    if (!tools.has(name)) throw new Error(`${c.id}: unknown tool ${name}`);
  }
  for (const pattern of [...c.expect.calls, ...c.expect.order]) {
    const name = typeof pattern === "string" ? pattern : pattern.name;
    if (builtIn(name)) continue;
    const mock = c.setup.mocks[name];
    if (!mock || !matchesCall({ name, args: mock.input }, pattern))
      throw new Error(`${c.id}: missing or incompatible mock for ${name}`);
  }
  const system = leanSystem(
    [
      "You work for Acme.",
      AGENT_CONDUCT_POLICY,
      FOLLOW_THROUGH,
      securityAndDataBlock(true, false),
      `# Approvals\n${approvalsLine(world.approvals, false)}`,
      chatFormatBlock(),
      c.profile === "doug-right-hand" && RIGHT_HAND_RESOLVE,
      c.profile === "coder" && T3_CODER_PLAYBOOK,
      describeCapabilities(held, [], noComputer, { compact: true }),
      DELIVERY_RULE,
    ]
      .filter(Boolean)
      .join("\n\n"),
  ).text;
  const messages: ModelMessage[] = [
    ...priorTurns,
    { role: "user", content: world.channel ? `# ${world.channel}\n${prompt}` : prompt },
  ];
  const request = { model, messages, system, tools: direct, maxTokens: 2048 } satisfies ModelRequest;
  return { request, all, tools, names, deferred };
}
export type World = ReturnType<typeof buildWorld>;

export function measure(value: unknown) {
  const json = JSON.stringify(value);
  return { bytes: Buffer.byteLength(json), tokens: countTokens(json) };
}
export function contextReport({ request, deferred }: World) {
  return {
    system: measure(request.system),
    sections: Object.fromEntries(
      [...contextSections(request.system)].map(([name, value]) => [name || "preamble", measure(value)]),
    ),
    direct: { count: request.tools.length, ...measure(request.tools) },
    deferred: { count: deferred.length, ...measure(deferred.map(spec)) },
  };
}
