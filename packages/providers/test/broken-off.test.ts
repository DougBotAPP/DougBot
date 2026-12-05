import { describe, expect, test } from "bun:test";
import {
  createAnthropicProvider,
  createOpenAIProvider,
  createOpenRouterProvider,
  type ModelProvider,
  ProviderError,
  providerCause,
} from "../src";

const event = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const line = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;

/** A reply under way (`begun`), then `tail`, then the connection fails (`reset`) or the stream just ends. */
const transport = (begun: string, tail = "", how: "reset" | "ends" = "ends") => {
  let sent = false;
  return (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(new TextEncoder().encode(begun + tail));
          } else if (how === "reset") c.error(new TypeError("terminated"));
          else c.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )) as unknown as typeof fetch;
};

const claude =
  event("message_start", {
    type: "message_start",
    message: {
      id: "m",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  }) +
  event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
  event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half" } });
const claudeError = (type: string) => event("error", { type: "error", error: { type, message: "no" } });

const part = { type: "output_text", text: "", annotations: [] };
const gpt =
  event("response.created", {
    type: "response.created",
    sequence_number: 0,
    response: { id: "r", object: "response", status: "in_progress", output: [] },
  }) +
  event("response.output_item.added", {
    type: "response.output_item.added",
    sequence_number: 1,
    output_index: 0,
    item: { type: "message", id: "i", role: "assistant", status: "in_progress", content: [] },
  }) +
  event("response.content_part.added", {
    type: "response.content_part.added",
    sequence_number: 2,
    output_index: 0,
    content_index: 0,
    item_id: "i",
    part,
  }) +
  event("response.output_text.delta", {
    type: "response.output_text.delta",
    sequence_number: 3,
    output_index: 0,
    content_index: 0,
    item_id: "i",
    delta: "Half",
  });
const gptError = (code: string) => event("error", { type: "error", code, message: "no", sequence_number: 4 });

const chat = line({
  id: "c",
  object: "chat.completion.chunk",
  model: "x",
  choices: [{ index: 0, delta: { content: "Half" } }],
});

const adapters: [string, (via: typeof fetch) => ModelProvider, string, string, string][] = [
  [
    "Anthropic",
    (via) => createAnthropicProvider({ fetch: via, maxRetries: 0 }),
    "claude-sonnet-5-5",
    claude,
    claudeError("api_error"),
  ],
  [
    "OpenAI",
    (via) => createOpenAIProvider({ fetch: via, maxRetries: 0 }),
    "gpt-6.1-sol",
    gpt,
    gptError("server_error"),
  ],
  [
    "OpenRouter",
    (via) => createOpenRouterProvider({ fetch: via, maxRetries: 0 }),
    "x/y",
    chat,
    line({ error: { message: "no" } }),
  ],
  [
    "a workspace's endpoint",
    (via) =>
      createOpenRouterProvider({
        fetch: via,
        maxRetries: 0,
        compatible: { id: "custom", baseURL: "http://x.invalid/v1" },
      }),
    "llama",
    chat,
    line({ error: { message: "no" } }),
  ],
];

const call = (provider: ModelProvider, model: string) =>
  provider
    .stream(
      { model, system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
      { apiKey: "k", onDelta() {} },
    )
    .then(
      () => null,
      (e: unknown) => e as ProviderError,
    );

describe("a reply that breaks off with no HTTP status reads as the provider unavailable, on every adapter", () => {
  for (const [name, make, model, begun, serverError] of adapters) {
    test(name, async () => {
      for (const fetch of [
        transport(begun, "", "reset"),
        transport(begun),
        transport(begun, "data: {not json\n\n"),
        transport(begun, serverError),
      ]) {
        const error = await call(make(fetch), model);
        expect(error).toBeInstanceOf(ProviderError);
        expect(error).toMatchObject({ dropped: true, retryable: true });
        expect(error && providerCause(error)).toBe("down");
      }
    });
  }

  test("a refusal told inside the stream stays a refusal", async () => {
    const refusals: [(typeof adapters)[number], string][] = [
      [adapters[0] as (typeof adapters)[number], claudeError("invalid_request_error")],
      [adapters[1] as (typeof adapters)[number], gptError("rate_limit_exceeded")],
      [adapters[2] as (typeof adapters)[number], line({ error: { code: 400, message: "no" } })],
    ];
    for (const [[, make, model, begun], tail] of refusals) {
      const error = await call(make(transport(begun, tail)), model);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error?.dropped).toBeUndefined();
    }
  });
});
