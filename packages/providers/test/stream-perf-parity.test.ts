import { describe, expect, test } from "bun:test";
import {
  createAnthropicProvider,
  createOpenRouterProvider,
  type ModelMessage,
  ProviderError,
  withoutImages,
} from "../src";
import { scripted, sse } from "./scripted";

const start = (input: number, model = "claude-sonnet-5-5") => ({
  type: "message_start",
  message: {
    id: "msg_parity",
    type: "message",
    role: "assistant",
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: input, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
  },
});

describe("withoutImages fast-path parity", () => {
  test("returns the identical array reference when no message carries tool images", () => {
    const clean: ModelMessage[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "calling tool" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "context" },
          { type: "tool_result", toolUseId: "tu_1", content: "ok" },
        ],
      },
    ];
    expect(withoutImages(clean, "deepseek-v4")).toBe(clean);
  });

  test("strips tool images while preserving unmodified messages by reference", () => {
    const first: ModelMessage = { role: "user", content: "hi" };
    const second: ModelMessage = {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: "tu_1",
          content: "screenshot attached",
          images: [{ mediaType: "image/png", data: "AAAA" }],
        },
      ],
    };
    const msgs: ModelMessage[] = [first, second];
    const stripped = withoutImages(msgs, "deepseek-v4");
    expect(stripped).not.toBe(msgs);
    expect(stripped[0]).toBe(first);
    expect(stripped[1]).not.toBe(second);
    const blocks = stripped[1]!.content as { type: string; content?: string; images?: unknown }[];
    expect(blocks[0]?.images).toBeUndefined();
    expect(blocks[0]?.content).toContain("screenshot attached");
    expect(blocks[0]?.content).toContain("The picture is not shown to you");
  });
});

describe("Anthropic direct stream accumulator parity", () => {
  test("assembles thinking, text, chunked tool_use JSON, empty tool_use, and opaque blocks identically", async () => {
    const bigPayload = { path: "src/index.ts", lines: Array.from({ length: 50 }, (_, i) => `line_${i}`) };
    const bigJson = JSON.stringify(bigPayload);
    const { fetcher } = scripted(
      sse([
        start(40),
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1. " } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 2." } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_full_abc" } },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "redacted_thinking", data: "opaque_blob" },
        },
        { type: "content_block_stop", index: 1 },
        { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Hello " } },
        { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "world" } },
        { type: "content_block_stop", index: 2 },
        {
          type: "content_block_start",
          index: 3,
          content_block: { type: "tool_use", id: "toolu_big", name: "write_file", input: {} },
        },
        {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: bigJson.slice(0, 40) },
        },
        {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: bigJson.slice(40) },
        },
        { type: "content_block_stop", index: 3 },
        {
          type: "content_block_start",
          index: 4,
          content_block: { type: "tool_use", id: "toolu_empty", name: "ping", input: {} },
        },
        { type: "content_block_stop", index: 4 },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: 77 },
        },
        { type: "message_stop" },
      ]),
    );
    const provider = createAnthropicProvider({ fetch: fetcher, maxRetries: 0 });
    const deltas: string[] = [];
    const res = await provider.stream(
      { model: "claude-sonnet-5-5", system: "sys", messages: [{ role: "user", content: "go" }], maxTokens: 1024 },
      { apiKey: "sk-test", onDelta: (d) => deltas.push(d) },
    );

    expect(deltas.join("")).toBe("Hello world");
    expect(res.text).toBe("Hello world");
    expect(res.stopReason).toBe("tool_use");
    expect(res.usage).toEqual({
      inputTokens: 40,
      outputTokens: 77,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
    });
    expect(res.content).toEqual([
      {
        type: "opaque",
        provider: "anthropic",
        data: { type: "thinking", thinking: "Step 1. Step 2.", signature: "sig_full_abc" },
      },
      {
        type: "opaque",
        provider: "anthropic",
        data: { type: "redacted_thinking", data: "opaque_blob" },
      },
      { type: "text", text: "Hello world" },
      { type: "tool_use", id: "toolu_big", name: "write_file", input: bigPayload },
      { type: "tool_use", id: "toolu_empty", name: "ping", input: {} },
    ]);
  });

  test("preserves broken_off partial output when stream terminates before message_stop", async () => {
    const truncated = [
      start(12),
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial reply" } },
    ];
    const body = truncated.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    const provider = createAnthropicProvider({
      maxRetries: 0,
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });

    let caught: unknown;
    try {
      await provider.stream(
        { model: "claude-sonnet-5-5", system: "sys", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
        { apiKey: "sk-test", onDelta: () => {} },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as ProviderError).dropped).toBe(true);
    expect((caught as ProviderError).partial?.outputChars).toBe("Partial reply".length);
  });

  test("rejects malformed tool JSON in input_json_delta", async () => {
    const { fetcher } = scripted(
      sse([
        start(10),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_bad", name: "bad_tool", input: {} },
        },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"unclosed":' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ]),
    );
    const provider = createAnthropicProvider({ fetch: fetcher, maxRetries: 0 });
    await expect(
      provider.stream(
        { model: "claude-sonnet-5-5", system: "sys", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
        { apiKey: "sk-test", onDelta: () => {} },
      ),
    ).rejects.toThrow();
  });
});

describe("OpenRouter Map-indexed reasoning_details and tool_calls parity", () => {
  test("merges interleaved reasoning_details and tool_calls accurately in index order", async () => {
    const chunks = [
      {
        model: "deepseek/deepseek-r1",
        choices: [
          {
            delta: {
              reasoning_details: [
                { index: 0, type: "reasoning.text", text: "First " },
                { index: 1, type: "reasoning.encrypted", data: "enc1" },
              ],
            },
          },
        ],
      },
      {
        model: "deepseek/deepseek-r1",
        choices: [
          {
            delta: {
              reasoning_details: [
                { index: 0, type: "reasoning.text", text: "thought.", signature: "sigA" },
                { index: 1, type: "reasoning.encrypted", data: "enc2" },
              ],
              tool_calls: [
                { index: 0, id: "call_0", function: { name: "search", arguments: '{"q":' } },
                { index: 1, id: "call_1", function: { name: "fetch", arguments: '{"url":"https://a.test"}' } },
              ],
            },
          },
        ],
      },
      {
        model: "deepseek/deepseek-r1",
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '"hello"}' } }],
            },
          },
        ],
      },
      {
        model: "deepseek/deepseek-r1",
        choices: [{ finish_reason: "tool_calls", delta: {} }],
        usage: { prompt_tokens: 15, completion_tokens: 30 },
      },
    ];
    const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
    const provider = createOpenRouterProvider({
      maxRetries: 0,
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    const res = await provider.stream(
      { model: "deepseek/deepseek-r1", system: "sys", messages: [{ role: "user", content: "hi" }], maxTokens: 512 },
      { apiKey: "or-key", onDelta: () => {} },
    );

    expect(res.stopReason).toBe("tool_use");
    const opaque = res.content.find((b) => b.type === "opaque");
    expect(opaque).toEqual({
      type: "opaque",
      provider: "openrouter",
      data: {
        details: [
          { index: 0, type: "reasoning.text", text: "First thought.", signature: "sigA" },
          { index: 1, type: "reasoning.encrypted", data: "enc1enc2" },
        ],
      },
    });
    const tools = res.content.filter((b) => b.type === "tool_use");
    expect(tools).toEqual([
      { type: "tool_use", id: "call_0", name: "search", input: { q: "hello" } },
      { type: "tool_use", id: "call_1", name: "fetch", input: { url: "https://a.test" } },
    ]);
  });
});
