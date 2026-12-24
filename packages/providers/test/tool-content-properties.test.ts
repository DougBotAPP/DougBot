import { expect, test } from "bun:test";
import {
  createAnthropicProvider,
  createGeminiProvider,
  createOpenAIProvider,
  createOpenRouterProvider,
  type ModelProvider,
  type ModelRequest,
  ProviderError,
} from "../src";
import { scripted } from "./scripted";

const quiet = { apiKey: "test", onDelta() {} };
const request = {
  model: "test",
  system: "s",
  maxTokens: 100,
  messages: [{ role: "user", content: "hi" }],
} satisfies ModelRequest;

async function sent(make: (via: typeof fetch) => ModelProvider, input: ModelRequest) {
  const { fetcher, requests } = scripted('{"error":{"message":"stop"}}', 400);
  await expect(make(fetcher).stream(input, quiet)).rejects.toMatchObject({ status: 400 });
  if (!requests[0]) throw new Error("Missing request");
  return requests[0].body;
}

test("75a641c054, fda8c15414 keep the text and ordered attachments of each tool result, including errors", async () => {
  const picture = {
    file: { mediaType: "image/png", data: "UE5H" },
    claude: { type: "image", source: { type: "base64", media_type: "image/png", data: "UE5H" } },
    gpt: { type: "input_image", image_url: "data:image/png;base64,UE5H", detail: "auto" },
  };
  for (const name of [undefined, "", "á📄東京.pdf"]) {
    const pdf = {
      file: { mediaType: "application/pdf", data: "UERG", name, pages: 2 },
      claude: {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "UERG" },
        ...(name ? { title: name } : {}),
      },
      gpt: { type: "input_file", filename: name ?? "file.pdf", file_data: "data:application/pdf;base64,UERG" },
    };
    for (const files of [[], [picture], [pdf], [picture, pdf], [pdf, picture, pdf]]) {
      for (const isError of [false, true]) {
        const content = name ?? "résumé\n👩🏽‍💻";
        const images = files.map((f) => f.file);
        const input: ModelRequest = {
          ...request,
          messages: [
            ...request.messages,
            { role: "assistant", content: [{ type: "tool_use", id: "c", name: "read", input: {} }] },
            { role: "user", content: [{ type: "tool_result", toolUseId: "c", content, images, isError }] },
          ],
        };
        const claude = await sent(
          (fetch) => createAnthropicProvider({ fetch, compat: { images: true, toolChoiceAny: false } }),
          input,
        );
        expect((claude.messages as unknown[]).at(-1)).toEqual({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "c",
              ...(isError ? { is_error: true } : {}),
              content: files.length ? [{ type: "text", text: content }, ...files.map((f) => f.claude)] : content,
            },
          ],
        });
        const gpt = await sent((fetch) => createOpenAIProvider({ fetch }), input);
        const text = isError ? `ERROR: ${content}` : content;
        expect((gpt.input as unknown[]).at(-1)).toEqual({
          type: "function_call_output",
          call_id: "c",
          output: files.length ? [{ type: "input_text", text }, ...files.map((f) => f.gpt)] : text,
        });
      }
    }
  }
});

test("917be085fa, 56bc20c459 only replay thinking since this provider's last restart and keep compatible cache TTLs", async () => {
  const provider = "compat";
  for (const restart of [undefined, "another", provider]) {
    for (const type of ["thinking", "redacted_thinking"]) {
      const old = { type, signature: "é👀" };
      const fresh = { type, signature: "é🖋️" };
      const call = { type: "tool_use" as const, id: "c", name: "find", input: {} };
      const body = await sent(
        (fetch) => createAnthropicProvider({ fetch, id: provider, compat: { toolChoiceAny: false } }),
        {
          ...request,
          cacheTtl: "1h",
          messages: [
            ...request.messages,
            { role: "assistant", content: [{ type: "opaque", provider, data: old }] },
            { role: "user", content: [{ type: "text", text: "前", cache: true }] },
            {
              role: "assistant",
              content: [
                { ...call, restart },
                { type: "opaque", provider, data: fresh },
                { type: "opaque", provider: "another", data: old },
              ],
            },
          ],
        },
      );
      expect(body.messages).toEqual([
        ...request.messages,
        ...(restart === provider ? [] : [{ role: "assistant", content: [old] }]),
        { role: "user", content: [{ type: "text", text: "前", cache_control: { type: "ephemeral" } }] },
        { role: "assistant", content: [call, fresh] },
      ]);
    }
  }
});

test("ed17987fda distinguishes interrupted tool calls from malformed arguments at every Unicode split", async () => {
  const input = { q: 'á"👩🏽‍💻\n東京' };
  const args = JSON.stringify(input);
  for (let split = 0; split <= args.length; split++) {
    const pieces = [args.slice(0, split), args.slice(split)];
    const index = split % 3; // A provider can skip indices.
    for (const gemini of [true, false]) {
      const read = (parts: string[], finished: boolean) => {
        const events = gemini
          ? [
              { event_type: "step.start", index, step: { type: "function_call", id: "c", name: "find" } },
              ...parts.map((s) => ({
                event_type: "step.delta",
                index,
                delta: { type: "arguments_delta", arguments: s },
              })),
              ...(finished
                ? [{ event_type: "interaction.completed", interaction: { status: "requires_action" } }]
                : []),
            ]
          : [
              ...parts.map((s) => ({
                choices: [{ delta: { tool_calls: [{ index, id: "c", function: { name: "find", arguments: s } }] } }],
              })),
              ...(finished ? [{ choices: [{ finish_reason: "tool_calls" }] }] : []),
            ];
        const { fetcher: fetch } = scripted(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
        return (gemini ? createGeminiProvider({ fetch }) : createOpenRouterProvider({ fetch })).stream(request, quiet);
      };
      const reply = await read(pieces, true);
      expect(reply.content).toEqual([{ type: "tool_use", name: "find", id: "c", input }]);
      expect(reply.usageEstimated).toBe(gemini ? undefined : true);
      expect(reply.usage).toEqual({
        inputTokens: 1,
        outputTokens: Math.ceil(args.length / 4),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
      for (const finished of [false, true]) {
        const error = await read([...pieces, "!"], finished).catch((e: unknown) => e);
        if (!(error instanceof ProviderError)) throw new Error("Expected a failed tool call");
        expect(error.retryable).toBe(true);
        expect(error.dropped).toBe(finished ? undefined : true);
        expect(error.message).toStartWith("could not read the model's reply: ");
        expect(error.message.endsWith("the stream ended early")).toBe(!finished);
        expect(error.partial).toEqual({
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputChars: args.length + 1,
        });
      }
    }
  }
});
