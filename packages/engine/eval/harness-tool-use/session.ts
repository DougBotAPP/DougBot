import {
  CATALOG_CALL,
  CATALOG_DESCRIBE,
  CATALOG_SEARCH,
  createCredential,
  describeTools,
  SEND_MESSAGE,
  searchAnswer,
  sendMessageCall,
  unwrapToolCall,
  validateJson,
} from "@dougbot/engine";
import {
  type ContentBlock,
  createCustomProvider,
  customModelId,
  type ModelRequest,
  type ModelResult,
} from "@dougbot/providers";
import type { Fixture } from "../../test/fixtures";
import type { Trace } from "./grader";
import type { HarnessEvalCase } from "./schema";
import type { World } from "./world";

export type Respond = (request: ModelRequest) => Promise<Pick<ModelResult, "content" | "text" | "stopReason">>;

/** A throwaway organization's Model Gateway handles both endpoint protocols. */
export async function connect(
  f: Fixture,
  model: string,
  env: NodeJS.ProcessEnv,
  transport?: typeof fetch,
): Promise<Respond> {
  const anthropic = model.startsWith("claude-");
  const style = anthropic ? "anthropic" : "openai";
  const key = anthropic ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const apiKey = env[key];
  if (!apiKey) throw new Error(`Missing ${key}. Use --dry-run or --context for offline checks.`);
  const baseURL = anthropic
    ? (env.EVAL_HARNESS_ANTHROPIC_BASE_URL ?? "https://api.anthropic.com")
    : (env.EVAL_HARNESS_OPENAI_BASE_URL ?? "https://api.openai.com/v1");
  const credential = await createCredential(
    f.db,
    f.keyWrapper,
    f.owner.id,
    f.org.id,
    {
      provider: "custom",
      label: "Acme eval",
      apiKey,
      endpoint: { style, baseURL, models: [{ id: model }] },
    },
    { net: { allowPrivate: true } },
  );
  f.provider.stream = createCustomProvider({ fetch: transport }).stream;
  const agent = { ...f.agent, credentialId: credential.id, model: customModelId(credential.id, model) };
  return (request) =>
    f.gateway.stream({
      orgId: f.org.id,
      agentId: agent.id,
      agent,
      system: request.system,
      messages: request.messages,
      maxTokens: request.maxTokens,
      tools: request.tools,
      onDelta() {},
      signal: AbortSignal.timeout(120_000),
    });
}

type Use = Extract<ContentBlock, { type: "tool_use" }>;
/** Resolve discovery locally. Tool definitions may have executors, but model calls can only reach data. */
function reply(c: HarnessEvalCase, w: World, trace: Trace, use: Use): ContentBlock {
  let { name, input } = use;
  const result = (content: string, isError = false): ContentBlock => ({
    type: "tool_result",
    toolUseId: use.id,
    content,
    isError,
  });
  const fail = (why: string) => {
    trace.errors.push(`${name}: ${why}`);
    return result(why, true);
  };
  if (!w.names.has(name)) return fail("Tool not directly listed");
  if (name === CATALOG_CALL) {
    const inner = unwrapToolCall(input);
    if (!inner.ok) return fail(inner.error);
    name = inner.name;
    input = inner.input;
    if (!w.all.some((t) => t.name === name)) return fail("Unknown catalog tool");
  }
  if (name === SEND_MESSAGE) {
    const inner = sendMessageCall(input);
    if (!inner.ok) return fail(inner.error);
    name = inner.name;
    input = inner.input;
  }
  trace.calls.push({ name, args: input });
  const tool = w.tools.get(name);
  if (!tool) return fail("Unknown tool");
  const errors = validateJson(tool.inputSchema, input);
  if (errors.length) return fail(errors.join(", "));
  if (name === CATALOG_SEARCH) return result(JSON.stringify(searchAnswer(w.all, input)));
  if (name === CATALOG_DESCRIBE) return result(JSON.stringify(describeTools(w.all, input)));
  if (name === "say_now") {
    trace.texts.push(String(input.text));
    return result("Sent.");
  }
  const mock = c.setup.mocks[name];
  return mock ? result(mock.result, mock.isError) : fail("No fixture for this action");
}

export async function sample(c: HarnessEvalCase, w: World, respond: Respond): Promise<Trace> {
  const { request } = w;
  const messages = [...request.messages];
  const trace: Trace = {
    calls: [],
    texts: [],
    steps: 0,
    errors: [],
    systemBytes: Buffer.byteLength(JSON.stringify(request.system)),
    toolsBytes: Buffer.byteLength(JSON.stringify(request.tools)),
  };
  while (trace.steps < c.expect.maxSteps) {
    const turn = await respond({ ...request, messages: [...messages] });
    trace.steps++;
    trace.texts.push(turn.text);
    const uses = turn.content.filter((b): b is Use => b.type === "tool_use");
    if (!uses.length) {
      if (turn.stopReason !== "end_turn" || !turn.text.trim())
        trace.errors.push(`Incomplete reply (${turn.stopReason})`);
      return trace;
    }
    const results = uses.map((use) => reply(c, w, trace, use));
    messages.push({ role: "assistant", content: turn.content }, { role: "user", content: results });
    if (trace.errors.length) return trace;
  }
  trace.errors.push("Step limit reached without final reply");
  return trace;
}
