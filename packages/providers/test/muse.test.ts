import { describe, expect, test } from "bun:test";
import {
  type ContentBlock,
  costNanoUsd,
  createModelProviders,
  createMuseProvider,
  keyCheckRequest,
  type ModelRequest,
} from "../src";
import { scripted, sse } from "./scripted";

const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc" };
const call = {
  type: "function_call",
  id: "fc1",
  call_id: "call_1",
  name: "read_file",
  arguments: '{"path":"a.ts"}',
  status: "completed",
};
const said = {
  type: "message",
  id: "m1",
  role: "assistant",
  status: "completed",
  phase: "commentary",
  content: [{ type: "output_text", text: "Reading it.", annotations: [] }],
};
const response = {
  id: "resp_1",
  object: "response",
  created_at: 1,
  model: "muse-ember-1.1",
  status: "completed",
  incomplete_details: null,
  output: [reasoning, said, call],
  usage: {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 600 },
    output_tokens: 50,
    output_tokens_details: { reasoning_tokens: 10 },
    total_tokens: 1050,
  },
};
const body = sse([
  { type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress", output: [] } },
  ...response.output.flatMap((item, i) => [
    { type: "response.output_item.added", sequence_number: 2 * i + 1, output_index: i, item },
    { type: "response.output_item.done", sequence_number: 2 * i + 2, output_index: i, item },
  ]),
  { type: "response.completed", sequence_number: 9, response },
]);

const ask = async (request: Partial<ModelRequest> = {}) => {
  const { fetcher, requests } = scripted(body);
  const result = await createMuseProvider({ fetch: fetcher }).stream(
    {
      model: "muse-ember-1.1",
      system: "s",
      maxTokens: 100,
      messages: [{ role: "user", content: "Read a.ts" }],
      ...request,
    },
    { apiKey: "k", session: "conv", onDelta: () => {} },
  );
  return { result, sent: requests[0] };
};

describe("Muse on Meta's Model API", () => {
  test("goes to Meta's host with the key, and its reply comes back priced and with its reasoning its own", async () => {
    const { result, sent } = await ask();
    expect(sent?.url).toBe("https://api.meta.ai/v1/responses");
    expect(sent?.headers.get("authorization")).toBe("Bearer k");
    expect(sent?.body).toMatchObject({
      model: "muse-ember-1.1",
      instructions: "s",
      store: false,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "conv",
    });
    expect(result.stopReason).toBe("tool_use");
    expect(result.content.map((b) => b.type)).toEqual(["opaque", "text", "tool_use"]);
    expect(result.content[0]).toMatchObject({ provider: "meta" });
    // $0.07 in, $0.002 cached and $0.35 out per million.
    expect(costNanoUsd("muse-ember-1.1", result.usage)).toBe(400 * 70 + 600 * 2 + 50 * 350);
    expect(createModelProviders().meta?.id).toBe("meta");
  });

  test("it can't stop thinking: none asks for the least, and nothing asked for is high, never its own max", async () => {
    const effort = async (e?: ModelRequest["effort"]) => (await ask({ effort: e })).sent?.body.reasoning;
    expect(await effort("none")).toEqual({ effort: "minimal" });
    expect(await effort("low")).toEqual({ effort: "low" });
    expect(await effort()).toEqual({ effort: "high" });
    expect(keyCheckRequest("meta", new AbortController().signal)?.model).toBe("muse-ember-1.1");
  });

  test("a tool round trip replays in the shape Meta takes", async () => {
    const { result } = await ask();
    const foreign: ContentBlock = { type: "opaque", provider: "openai", data: { type: "reasoning", id: "rs_o" } };
    const { sent } = await ask({
      messages: [
        { role: "user", content: "Read a.ts" },
        { role: "assistant", content: [foreign, ...result.content] },
        { role: "user", content: [{ type: "tool_result", toolUseId: "call_1", content: "x" }] },
        // The last reasoning has nothing after it: a cut reply.
        {
          role: "assistant",
          content: [
            { type: "text", text: "It says x." },
            { type: "opaque", provider: "meta", data: { ...reasoning, id: "rs_2" } },
          ],
        },
        { role: "user", content: "And now?" },
      ],
    });
    expect(sent?.body.input).toEqual([
      { role: "user", content: "Read a.ts" },
      reasoning,
      { role: "assistant", content: "Reading it.", phase: "commentary" },
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}' },
      { type: "function_call_output", call_id: "call_1", output: "x" },
      { role: "assistant", content: "It says x." },
      { role: "user", content: "And now?" },
    ]);
  });
});
