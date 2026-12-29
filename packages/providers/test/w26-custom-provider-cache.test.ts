import { describe, expect, test } from "bun:test";
import {
  CUSTOM_PROVIDER_CACHE_MAX,
  createAnthropicProvider,
  createCustomProvider,
  createOpenRouterProvider,
  customModelId,
  customProviderCacheKey,
  type ModelRequest,
  type ModelResult,
  type StreamOptions,
} from "../src";
import { scripted, sse } from "./scripted";

const CRED = "0b9c8a52-4c1f-4f7e-9a11-7d0f2b6c3e10";
const OPENAI_MODEL = customModelId(CRED, "meta-llama/llama-4:70b");
const CLAUDE_MODEL = customModelId(CRED, "global.anthropic.claude-sonnet-5-5");
const NON_CLAUDE_MODEL = customModelId(CRED, "moonshotai.kimi-k2.5");

const CHAT_SSE =
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n' +
  "data: [DONE]\n\n";

const ANTHROPIC_SSE = sse([
  {
    type: "message_start",
    message: {
      id: "m1",
      type: "message",
      role: "assistant",
      model: "x",
      content: [],
      stop_reason: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    },
  },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]);

const baseRequest = (model: string): ModelRequest => ({
  model,
  system: "s",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 32,
});

const okResult = (model: string): ModelResult => ({
  text: "ok",
  content: [{ type: "text", text: "ok" }],
  model,
  stopReason: "end_turn",
  usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
});

describe("customProviderCacheKey security and normalization", () => {
  test("produces a SHA-256 hex digest that never leaks the raw apiKey", () => {
    const secret = "sk-live-secret-tenant-token-99887766";
    const key1 = customProviderCacheKey("openai", "https://gw.example/v1", secret, false, null);
    const key2 = customProviderCacheKey("openai", "https://gw.example/v1", `${secret}x`, false, null);

    expect(key1).toMatch(/^[0-9a-f]{64}$/);
    expect(key1).not.toContain(secret);
    expect(key1).not.toContain("sk-live");
    expect(key1).not.toBe(key2);
  });

  test("normalizes header order and distinguishes style, baseURL, images flag, and headers", () => {
    const kA = customProviderCacheKey("openai", "https://opencode.ai/zen/go/v1", "k", false, {
      "x-opencode-session": "s1",
      "user-agent": "agentes.chat/1.0",
    });
    const kB = customProviderCacheKey("openai", "https://opencode.ai/zen/go/v1", "k", false, {
      "user-agent": "agentes.chat/1.0",
      "x-opencode-session": "s1",
    });
    expect(kA).toBe(kB);

    const kAnthropicNoImg = customProviderCacheKey("anthropic", "https://gw.example/anthropic", "k", false, null);
    const kAnthropicImg = customProviderCacheKey("anthropic", "https://gw.example/anthropic", "k", true, null);
    expect(kAnthropicNoImg).not.toBe(kAnthropicImg);
  });
});

describe("createCustomProvider bounded LRU inner-provider cache", () => {
  test("reuses one cached inner provider across 1,000 invocations (vs 1,000 uncached)", async () => {
    let cachedConstructs = 0;
    let uncachedConstructs = 0;

    // Fast deterministic inner provider factory so 1,000 calls isolate cache + provider construction overhead.
    const makeStubOpenAI = (counter: () => void): typeof createOpenRouterProvider => {
      return (opts) => {
        counter();
        // Simulate real provider setup cost by instantiating the actual adapter once per miss.
        createOpenRouterProvider(opts);
        return {
          id: "custom",
          stream: async (req) => okResult(req.model),
        };
      };
    };

    const cachedProvider = createCustomProvider({
      maxRetries: 0,
      factories: { openai: makeStubOpenAI(() => cachedConstructs++) },
    });
    const uncachedProvider = createCustomProvider({
      maxRetries: 0,
      maxCacheEntries: 0,
      factories: { openai: makeStubOpenAI(() => uncachedConstructs++) },
    });

    const req = baseRequest(OPENAI_MODEL);
    const opts: StreamOptions = {
      apiKey: "k-tenant-alpha",
      endpoint: { style: "openai", baseURL: "https://gw.example/v1" },
      onDelta: () => {},
    };

    // Warmup
    await cachedProvider.stream(req, opts);
    await uncachedProvider.stream(req, opts);
    cachedConstructs = 0;
    uncachedConstructs = 0;

    // Re-create clean instances for exact 1,000-call count + timing.
    const cachedFresh = createCustomProvider({
      maxRetries: 0,
      factories: { openai: makeStubOpenAI(() => cachedConstructs++) },
    });
    const uncachedFresh = createCustomProvider({
      maxRetries: 0,
      maxCacheEntries: 0,
      factories: { openai: makeStubOpenAI(() => uncachedConstructs++) },
    });

    const tUncached0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      await uncachedFresh.stream(req, opts);
    }
    const uncachedMs = performance.now() - tUncached0;

    const tCached0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      await cachedFresh.stream(req, opts);
    }
    const cachedMs = performance.now() - tCached0;

    expect(uncachedConstructs).toBe(1000);
    expect(cachedConstructs).toBe(1);
    expect(cachedMs).toBeGreaterThanOrEqual(0);
    expect(uncachedMs).toBeGreaterThanOrEqual(0);
  });

  test("normalizes trailing slashes on baseURL and isolates keys, styles, image support, and OpenCode sessions", async () => {
    let openaiCount = 0;
    let anthropicCount = 0;
    const { fetcher: openaiFetch } = scripted(CHAT_SSE);
    const { fetcher: anthropicFetch } = scripted(ANTHROPIC_SSE);

    const provider = createCustomProvider({
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes("/v1/messages")) return anthropicFetch(url, init);
        return openaiFetch(url, init);
      }) as typeof fetch,
      maxRetries: 0,
      version: "1.0.0",
      factories: {
        openai: (opts) => {
          openaiCount += 1;
          return createOpenRouterProvider(opts);
        },
        anthropic: (opts) => {
          anthropicCount += 1;
          return createAnthropicProvider(opts);
        },
      },
    });

    // Trailing slash & whitespace hit the same OpenAI cache entry.
    await provider.stream(baseRequest(OPENAI_MODEL), {
      apiKey: "k-1",
      endpoint: { style: "openai", baseURL: "https://gw.example/v1" },
      onDelta: () => {},
    });
    await provider.stream(baseRequest(OPENAI_MODEL), {
      apiKey: "k-1",
      endpoint: { style: "openai", baseURL: " https://gw.example/v1/ " },
      onDelta: () => {},
    });
    expect(openaiCount).toBe(1);

    // Different apiKey on same endpoint gets its own entry.
    await provider.stream(baseRequest(OPENAI_MODEL), {
      apiKey: "k-2",
      endpoint: { style: "openai", baseURL: "https://gw.example/v1" },
      onDelta: () => {},
    });
    expect(openaiCount).toBe(2);

    // Anthropic endpoint separates Claude (images=true) from non-Claude (images=false), and reuses each.
    await provider.stream(baseRequest(CLAUDE_MODEL), {
      apiKey: "k-1",
      endpoint: { style: "anthropic", baseURL: "https://gw.example/anthropic" },
      onDelta: () => {},
    });
    await provider.stream(baseRequest(CLAUDE_MODEL), {
      apiKey: "k-1",
      endpoint: { style: "anthropic", baseURL: "https://gw.example/anthropic/" },
      onDelta: () => {},
    });
    expect(anthropicCount).toBe(1);

    await provider.stream(baseRequest(NON_CLAUDE_MODEL), {
      apiKey: "k-1",
      endpoint: { style: "anthropic", baseURL: "https://gw.example/anthropic" },
      onDelta: () => {},
    });
    expect(anthropicCount).toBe(2);

    // OpenCode with explicit session caches per session; no-session probe bypasses cache without polluting LRU.
    const beforeOpenCode = openaiCount;
    await provider.stream(baseRequest(OPENAI_MODEL), {
      apiKey: "oc-key",
      endpoint: { style: "openai", baseURL: "https://opencode.ai/zen/go/v1" },
      session: "sess-1",
      onDelta: () => {},
    });
    await provider.stream(baseRequest(OPENAI_MODEL), {
      apiKey: "oc-key",
      endpoint: { style: "openai", baseURL: "https://opencode.ai/zen/go/v1" },
      session: "sess-1",
      onDelta: () => {},
    });
    expect(openaiCount).toBe(beforeOpenCode + 1);

    await provider.stream(baseRequest(OPENAI_MODEL), {
      apiKey: "oc-key",
      endpoint: { style: "openai", baseURL: "https://opencode.ai/zen/go/v1" },
      session: "sess-2",
      onDelta: () => {},
    });
    expect(openaiCount).toBe(beforeOpenCode + 2);

    // Session-less OpenCode probe is not cached (each probe gets a fresh UUID header).
    await provider.stream(baseRequest(OPENAI_MODEL), {
      apiKey: "oc-key",
      endpoint: { style: "openai", baseURL: "https://opencode.ai/zen/go/v1" },
      onDelta: () => {},
    });
    await provider.stream(baseRequest(OPENAI_MODEL), {
      apiKey: "oc-key",
      endpoint: { style: "openai", baseURL: "https://opencode.ai/zen/go/v1" },
      onDelta: () => {},
    });
    expect(openaiCount).toBe(beforeOpenCode + 4);
  });

  test("enforces bounded LRU eviction and promotes recently used entries", async () => {
    expect(CUSTOM_PROVIDER_CACHE_MAX).toBe(64);
    const constructed: string[] = [];

    const provider = createCustomProvider({
      maxCacheEntries: 3,
      factories: {
        openai: (opts) => {
          const url = opts?.compatible?.baseURL ?? "";
          constructed.push(url);
          return { id: "custom", stream: async (req) => okResult(req.model) };
        },
      },
    });

    const call = (host: string) =>
      provider.stream(baseRequest(OPENAI_MODEL), {
        apiKey: "k-1",
        endpoint: { style: "openai", baseURL: `https://${host}/v1` },
        onDelta: () => {},
      });

    await call("a.example");
    await call("b.example");
    await call("c.example");
    expect(constructed).toEqual(["https://a.example/v1", "https://b.example/v1", "https://c.example/v1"]);

    // Touch "a" so "b" becomes least recently used.
    await call("a.example");
    expect(constructed).toHaveLength(3);

    // Inserting "d" evicts "b", keeping "c", "a", "d".
    await call("d.example");
    expect(constructed).toHaveLength(4);

    // "a", "c", "d" are still hits.
    await call("a.example");
    await call("c.example");
    await call("d.example");
    expect(constructed).toHaveLength(4);

    // "b" was evicted and must be reconstructed.
    await call("b.example");
    expect(constructed).toHaveLength(5);
    expect(constructed[4]).toBe("https://b.example/v1");
  });

  test("default cache caps memory at 64 entries under high endpoint churn", async () => {
    let constructions = 0;
    const provider = createCustomProvider({
      factories: {
        openai: () => {
          constructions += 1;
          return { id: "custom", stream: async (req) => okResult(req.model) };
        },
      },
    });

    const call = (n: number) =>
      provider.stream(baseRequest(OPENAI_MODEL), {
        apiKey: `key-${n}`,
        endpoint: { style: "openai", baseURL: `https://ep-${n}.example/v1` },
        onDelta: () => {},
      });

    for (let i = 0; i < 70; i++) await call(i);
    expect(constructions).toBe(70);

    // Most recent 64 entries (6..69) are all cache hits.
    for (let i = 6; i < 70; i++) await call(i);
    expect(constructions).toBe(70);

    // Oldest entry (0) was evicted and reconstructs once.
    await call(0);
    expect(constructions).toBe(71);
  });
});
