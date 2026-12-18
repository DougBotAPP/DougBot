import { describe, expect, test } from "bun:test";
import {
  createGeminiProvider,
  createOpenAIProvider,
  createOpenRouterProvider,
  type ModelProvider,
  type ModelRequest,
} from "../src";
import { cachesAtBreakpoints } from "../src/openai";

/** What each adapter puts on the wire for the prompt cache; the reply doesn't matter. */
async function sent(make: (f: typeof fetch) => ModelProvider, request: ModelRequest, session?: string) {
  let body: Record<string, unknown> = {};
  const transport = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? "{}"));
    return new Response('{"error":{"message":"stop"}}', {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  await make(transport)
    .stream(request, { apiKey: "sk-test-key", onDelta: () => {}, ...(session ? { session } : {}) })
    .catch(() => {});
  return body;
}
const openai = (f: typeof fetch) => createOpenAIProvider({ fetch: f, maxRetries: 0 });
const openrouter = (f: typeof fetch) => createOpenRouterProvider({ fetch: f, maxRetries: 0 });
const endpoint = (f: typeof fetch) =>
  createOpenRouterProvider({
    fetch: f,
    maxRetries: 0,
    compatible: { id: "own", baseURL: "https://llm.example.com/v1" },
  });
const gemini = (f: typeof fetch) => createGeminiProvider({ fetch: f });

/** An agent's turn: two cached system blocks, a history, and the turn's notes after the request (`laidOut`). */
const turn = (model: string): ModelRequest => ({
  model,
  system: [
    { text: "org", cache: true },
    { text: "agent", cache: true },
    { text: "now", after: true },
  ],
  messages: [
    { role: "user", content: "earlier" },
    { role: "assistant", content: "done" },
    { role: "user", content: "and this?" },
  ],
  notes: { at: 2, text: "# This turn" },
  maxTokens: 100,
});
const alone = (model: string): ModelRequest => ({
  model,
  system: "Judge this.",
  messages: [{ role: "user", content: "text" }],
  maxTokens: 10,
});
const mark = { prompt_cache_breakpoint: { mode: "explicit" } };
const five = { cache_control: { type: "ephemeral" } };
const hour = { cache_control: { type: "ephemeral", ttl: "1h" } };

test("which OpenAI models cache at breakpoints", () => {
  for (const m of ["gpt-5.6", "gpt-6-sol", "gpt-6.2-astra", "openai/gpt-6.1-terra"])
    expect(cachesAtBreakpoints(m)).toBe(true);
  for (const m of ["gpt-5", "gpt-5.5", "gpt-4.1", "o3", "qwen/qwen3-max"]) expect(cachesAtBreakpoints(m)).toBe(false);
});

describe("OpenAI", () => {
  test("the system is a first developer message, with breakpoints after it and after the history", async () => {
    const body = await sent(openai, turn("gpt-6.2-sol"), "conversation-1");
    expect(body.instructions).toBeUndefined();
    expect(body.input).toEqual([
      {
        role: "developer",
        content: [
          { type: "input_text", text: "org", ...mark },
          { type: "input_text", text: "agent", ...mark },
        ],
      },
      { role: "user", content: "earlier" },
      { role: "assistant", content: "done" },
      { role: "user", content: [{ type: "input_text", text: "and this?", ...mark }] },
      { role: "user", content: "# This turn" },
    ]);
    // OpenAI's own breakpoint at the latest message stays on, for the tool loop; the key would only split the count.
    expect(body.prompt_cache_options).toBeUndefined();
    expect(body.prompt_cache_key).toBeUndefined();
    expect(body.prompt_cache_retention).toBeUndefined();
  });

  test("never more than three breakpoints of our own", async () => {
    const request = turn("gpt-6.2-sol");
    request.system = ["a", "b", "c", "d"].map((text) => ({ text, cache: true }));
    const body = await sent(openai, request, "s");
    expect(JSON.stringify(body.input).split("prompt_cache_breakpoint").length - 1).toBe(3);
  });

  test("a call on its own writes its system alone", async () => {
    const body = await sent(openai, alone("gpt-6-luna"));
    expect(body.prompt_cache_options).toEqual({ mode: "explicit" });
    expect(body.input).toEqual([
      { role: "developer", content: [{ type: "input_text", text: "Judge this.", ...mark }] },
      { role: "user", content: "text" },
    ]);
  });

  test("a model before GPT-5.6 keeps its instructions and is routed by the conversation", async () => {
    const body = await sent(openai, turn("gpt-5"), "conversation-1");
    expect(body).toMatchObject({ instructions: "org\n\nagent", prompt_cache_key: "conversation-1" });
    expect(JSON.stringify(body)).not.toContain("prompt_cache_breakpoint");
    expect((await sent(openai, alone("gpt-5"))).prompt_cache_key).toBeUndefined();
  });
});

describe("OpenRouter", () => {
  const parts = (body: Record<string, unknown>) => {
    const messages = body.messages as { content: unknown }[];
    return { system: messages[0]?.content, request: messages.at(-1)?.content };
  };

  test("Claude: the system and the history's end for an hour, the automatic one on top for five minutes", async () => {
    const body = await sent(openrouter, { ...turn("anthropic/claude-opus-5.5"), cacheTtl: "1h" }, "conversation-1");
    expect(parts(body)).toEqual({
      system: [
        { type: "text", text: "org", ...hour },
        { type: "text", text: "agent", ...hour },
      ],
      request: [
        { type: "text", text: "and this?", ...hour },
        { type: "text", text: "# This turn" },
      ],
    });
    expect(body).toMatchObject({ ...five, session_id: "conversation-1" });
  });

  test("GPT-5.6 and later and the models that cache only where told: the same places, with no hour", async () => {
    for (const model of ["openai/gpt-6.2-sol", "qwen/qwen3-max", "deepseek/deepseek-v3.2"]) {
      const body = await sent(openrouter, { ...turn(model), cacheTtl: "1h" }, "s");
      expect(parts(body).request).toEqual([
        { type: "text", text: "and this?", ...five },
        { type: "text", text: "# This turn" },
      ]);
      expect(JSON.stringify(body)).not.toContain('"ttl"');
      expect(body.cache_control).toBeUndefined();
    }
  });

  test("the others cache by themselves: no marker, only the conversation's id", async () => {
    const body = await sent(openrouter, turn("z-ai/glm-5"), "s");
    expect(JSON.stringify(body)).not.toContain("cache_control");
    expect(parts(body).request).toBe("and this?\n\n# This turn");
    expect(body.session_id).toBe("s");
    expect((await sent(openrouter, turn("z-ai/glm-5"))).session_id).toBeUndefined();
  });

  test("a workspace's own endpoint gets none of it", async () => {
    const body = await sent(endpoint, { ...turn("anthropic/claude-opus-5.5"), cacheTtl: "1h" }, "s");
    expect(JSON.stringify(body)).not.toMatch(/cache_control|session_id|breakpoint/);
  });
});

describe("Gemini", () => {
  test("only a call on its own, on a model whose cache writes are paid, turns them off", async () => {
    expect((await sent(gemini, alone("gemini-4-neon"))).cache_control).toEqual({ mode: "off" });
    expect((await sent(gemini, alone("gemini-4-neon"), "s")).cache_control).toBeUndefined();
    expect((await sent(gemini, turn("gemini-4-neon"))).cache_control).toBeUndefined();
    expect((await sent(gemini, alone("gemini-3.8-flash"))).cache_control).toBeUndefined();
  });
});
