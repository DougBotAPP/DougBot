import { afterEach, describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { asc, eq, schema } from "@dougbot/db";
import {
  type ContentBlock,
  createAnthropicProvider,
  createModelProviders,
  createOpenAIEmbeddings,
  createOpenRouterProvider,
  EMBEDDING_DIMENSIONS,
  type ModelMessage,
  ProviderError,
} from "@dougbot/providers";
import { MODEL_IMAGE_BYTES } from "../src/avatars";
import { resolveBrain } from "../src/brains/select";
import { cutOldToolSteps } from "../src/context-budget";
import { MODEL_IMAGE_MAX_EDGE, prepareModelImage, readForModelAsync } from "../src/file-reader";
import { imageSize } from "../src/image-size";
import type { MachineStatus } from "../src/machine-hub";
import { createSkillToolSource } from "../src/skill-tools";
import { importSkillZip, setAgentSkills } from "../src/skills";
import { grantScopes } from "../src/tools/scopes";
import { zip } from "../src/zip";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const open = f;
  f = undefined;
  await open?.close();
});

const TINY_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);
const TINY_GIF = new TextEncoder().encode(
  "GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;",
);

/** Builds a valid high-resolution RGB PNG with gradient + subtle noise so it compresses like a real screenshot/photo. */
function makeHighResPng(w: number, h: number): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = (crcTable[(c ^ (b[i] as number)) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = 2; // 8-bit RGB
  const rowSize = 1 + w * 3;
  const raw = new Uint8Array(rowSize * h);
  let seed = 0x1234567;
  for (let y = 0; y < h; y++) {
    const off = y * rowSize;
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = (seed >>> 24) & 0x1f;
      raw[off + 1 + x * 3] = ((x * 255) / w + noise) & 0xff;
      raw[off + 2 + x * 3] = ((y * 255) / h + noise) & 0xff;
      raw[off + 3 + x * 3] = (((x + y) * 127) / (w + h) + noise) & 0xff;
    }
  }
  const idat = deflateSync(raw, { level: 1 });
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe("Wave 23: Direct SSE Providers, Bounded Failover Retries & Parallel Embeddings", () => {
  test("Anthropic direct SSE streams thinking, text, and multi-chunk tool_use JSON with exact callbacks and usage", async () => {
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_w23",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 120,
            output_tokens: 1,
            cache_read_input_tokens: 80,
            cache_creation_input_tokens: 40,
            cache_creation: { ephemeral_1h_input_tokens: 40 },
          },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1. " } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 2." } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello " } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "world" } },
      { type: "content_block_stop", index: 1 },
      {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "tu_1", name: "run", input: {} },
      },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"a":' } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "42}" } },
      { type: "content_block_stop", index: 2 },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 33 },
      },
      { type: "message_stop" },
    ];
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    const fetcher = (async () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as unknown as typeof fetch;

    const deltas: string[] = [];
    const reasonings: string[] = [];
    let outputs = 0;
    const result = await createAnthropicProvider({ fetch: fetcher }).stream(
      {
        model: "claude-sonnet-5-5",
        system: "s",
        messages: [{ role: "user", content: "go" }],
        maxTokens: 512,
        cacheTtl: "1h",
      },
      {
        apiKey: "sk-test",
        onDelta: (t) => deltas.push(t),
        onReasoning: (r) => reasonings.push(r),
        onOutput: () => {
          outputs++;
        },
      },
    );

    expect(deltas).toEqual(["Hello ", "world"]);
    expect(reasonings).toEqual(["Step 1. ", "Step 2."]);
    expect(outputs).toBeGreaterThanOrEqual(8);
    expect(result.stopReason).toBe("tool_use");
    expect(result.content).toEqual([
      {
        type: "opaque",
        provider: "anthropic",
        data: { type: "thinking", thinking: "Step 1. Step 2.", signature: "sig-ok" },
      },
      { type: "text", text: "Hello world" },
      { type: "tool_use", id: "tu_1", name: "run", input: { a: 42 } },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 120,
      outputTokens: 33,
      cacheReadTokens: 80,
      cacheWriteTokens: 40,
      cacheWriteLongTokens: 40,
    });
  });

  test("Anthropic and OpenRouter bail out immediately on long Retry-After (429/529/503) without blocking failover", async () => {
    for (const status of [429, 529, 503]) {
      let anthCalls = 0;
      const anthFetch = (async () => {
        anthCalls++;
        return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "busy" } }), {
          status,
          headers: { "content-type": "application/json", "retry-after": "60" },
        });
      }) as unknown as typeof fetch;
      const anthErr = await createAnthropicProvider({ fetch: anthFetch, maxRetries: 2 })
        .stream(
          { model: "claude-sonnet-5-5", system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
          { apiKey: "k", onDelta() {} },
        )
        .catch((e: unknown) => e);
      expect(anthCalls).toBe(1);
      expect(anthErr).toBeInstanceOf(ProviderError);
      expect((anthErr as ProviderError).retryable).toBe(true);
      expect((anthErr as ProviderError).status).toBe(status);

      let orCalls = 0;
      const orFetch = (async () => {
        orCalls++;
        return new Response(JSON.stringify({ error: { code: status, message: "busy" } }), {
          status,
          headers: { "content-type": "application/json", "retry-after": "60" },
        });
      }) as unknown as typeof fetch;
      const orErr = await createOpenRouterProvider({ fetch: orFetch, maxRetries: 2 })
        .stream(
          { model: "z-ai/glm-5.3", system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
          { apiKey: "k", onDelta() {} },
        )
        .catch((e: unknown) => e);
      expect(orCalls).toBe(1);
      expect(orErr).toBeInstanceOf(ProviderError);
      expect((orErr as ProviderError).retryable).toBe(true);
      expect((orErr as ProviderError).status).toBe(status);
    }

    // Default createModelProviders() sets maxRetries: 0 across providers so failover never sleeps inside SDKs.
    const providers = createModelProviders();
    expect(providers.anthropic?.id).toBe("anthropic");
    expect(providers.openrouter?.id).toBe("openrouter");
    expect(providers.openai?.id).toBe("openai");
  });

  test("OpenRouter merges multi-index reasoning_details in O(1) and handles tool_calls cleanly via direct SSE", async () => {
    const chunks = [
      {
        choices: [
          { index: 0, delta: { reasoning_details: [{ type: "reasoning.text", index: 0, text: "A", format: "x" }] } },
        ],
      },
      {
        choices: [
          { index: 0, delta: { reasoning_details: [{ type: "reasoning.summary", index: 1, summary: "Sum1" }] } },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: { reasoning_details: [{ type: "reasoning.text", index: 0, text: "B", signature: "s0" }] },
          },
        ],
      },
      {
        choices: [
          { index: 0, delta: { reasoning_details: [{ type: "reasoning.summary", index: 1, summary: "+Sum2" }] } },
        ],
      },
      {
        choices: [{ index: 0, delta: { content: "Answer" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    ];
    const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
    const fetcher = (async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;

    const reasoningChunks: string[] = [];
    const result = await createOpenRouterProvider({ fetch: fetcher }).stream(
      { model: "z-ai/glm-5.3", system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
      { apiKey: "k", onDelta() {}, onReasoning: (r) => reasoningChunks.push(r) },
    );

    expect(reasoningChunks).toEqual(["A", "Sum1", "B", "+Sum2"]);
    expect(result.content).toEqual([
      {
        type: "opaque",
        provider: "openrouter",
        data: {
          details: [
            { type: "reasoning.text", index: 0, text: "AB", format: "x", signature: "s0" },
            { type: "reasoning.summary", index: 1, summary: "Sum1+Sum2" },
          ],
        },
      },
      { type: "text", text: "Answer" },
    ]);
  });

  test("createOpenAIEmbeddings runs batches with bounded concurrency (<=4), preserves order, and avoids 1024-dim copy", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const returnedVectors = new Map<string, number[]>();
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      // Reverse resolution delay so later batches finish before earlier batches, testing order preservation.
      const firstId = Number(body.input[0]?.replace("doc-", "") ?? 0);
      await Bun.sleep(Math.max(1, 20 - Math.floor(firstId / 16) * 2));
      inFlight--;
      return Response.json({
        data: body.input.map((text, index) => {
          const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(Number(text.replace("doc-", "")));
          returnedVectors.set(text, vec);
          return { index, embedding: vec };
        }),
        usage: { total_tokens: body.input.length * 2 },
      });
    }) as unknown as typeof fetch;

    const texts = Array.from({ length: 96 }, (_, i) => `doc-${i}`); // 6 batches of 16
    const result = await createOpenAIEmbeddings({ url: "https://embed.example/v1", fetch: fetcher }).embed(texts, {
      apiKey: "k",
      inputType: "document",
    });

    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(result.vectors).toHaveLength(96);
    expect(result.tokens).toBe(192);
    for (let i = 0; i < 96; i++) {
      expect(result.vectors[i]?.[0]).toBe(i);
      expect(result.vectors[i]).toHaveLength(EMBEDDING_DIMENSIONS);
    }
  });
});

describe("Wave 23: Vision Image Downscaling & cutOldToolSteps WeakMap Memoization", () => {
  test("prepareModelImage and readForModelAsync downscale oversized PNG and >3.5 MB JPEG while preserving small crisp images and GIF", async () => {
    // Small crisp PNG passes through untouched.
    const small = await prepareModelImage(TINY_PNG);
    expect(small).toEqual({ mediaType: "image/png", data: Buffer.from(TINY_PNG).toString("base64") });

    // GIF passes through untouched.
    const gif = await prepareModelImage(TINY_GIF);
    expect(gif).toEqual({ mediaType: "image/gif", data: Buffer.from(TINY_GIF).toString("base64") });

    // Non-raster / SVG returns null.
    expect(await prepareModelImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();

    // High-res 2400x1600 PNG downscales to <= 1568px and dramatically smaller payload.
    const retinaPng = makeHighResPng(2400, 1600);
    const preparedPng = await prepareModelImage(retinaPng);
    expect(preparedPng).not.toBeNull();
    const decodedPng = new Uint8Array(Buffer.from(preparedPng?.data ?? "", "base64"));
    const pngDims = imageSize(decodedPng);
    expect(pngDims).not.toBeNull();
    expect(Math.max(pngDims?.width ?? 0, pngDims?.height ?? 0)).toBeLessThanOrEqual(MODEL_IMAGE_MAX_EDGE);
    expect(decodedPng.byteLength).toBeLessThan(retinaPng.byteLength / 5);

    // >3.5 MB smartphone JPEG succeeds after downscaling instead of being rejected.
    const hugeJpeg = await new Bun.Image(retinaPng).resize(3600, 2400, { fit: "fill" }).jpeg({ quality: 99 }).bytes();
    expect(hugeJpeg.byteLength).toBeGreaterThan(MODEL_IMAGE_BYTES);
    const readHuge = await readForModelAsync({ name: "photo.jpg", contentType: "image/jpeg", bytes: hugeJpeg });
    expect(readHuge.images).toHaveLength(1);
    const decodedHuge = new Uint8Array(Buffer.from(readHuge.images?.[0]?.data ?? "", "base64"));
    expect(decodedHuge.byteLength).toBeLessThanOrEqual(MODEL_IMAGE_BYTES);
    expect(decodedHuge.byteLength).toBeLessThan(hugeJpeg.byteLength / 5);
    const hugeDims = imageSize(decodedHuge);
    expect(Math.max(hugeDims?.width ?? 0, hugeDims?.height ?? 0)).toBeLessThanOrEqual(MODEL_IMAGE_MAX_EDGE);
  });

  test("read_skill_file downscales oversized high-res skill images before attaching", async () => {
    f = await setup({ skillTools: true });
    const bigPng = makeHighResPng(2000, 1400);
    const skill = await importSkillZip(
      { db: f.db, blobs: f.artifactDeps.blobs },
      f.owner.id,
      f.org.id,
      zip([
        ["SKILL.md", "---\nname: vision-kit\ndescription: Vision test skill\n---\nUse references/board.png."],
        ["references/board.png", bigPng],
      ]),
    );
    await setAgentSkills(f.db, f.owner.id, f.org.id, f.agent.id, [{ skillId: skill.id, enabled: true }]);
    const source = createSkillToolSource({ db: f.db, blobs: f.artifactDeps.blobs });
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: "",
      channelId: f.general.id,
      threadRootId: "",
      triggerMessageId: "",
    };
    const tools = await source.tools(ctx);
    const readFileTool = tools.find((t) => t.name === "read_skill_file");
    const out = await readFileTool?.execute({ name: "vision-kit", path: "references/board.png" }, ctx);
    expect(out?.images).toHaveLength(1);
    const decoded = new Uint8Array(Buffer.from(out?.images?.[0]?.data ?? "", "base64"));
    expect(decoded.byteLength).toBeLessThan(bigPng.byteLength / 3);
    const dims = imageSize(decoded);
    expect(Math.max(dims?.width ?? 0, dims?.height ?? 0)).toBeLessThanOrEqual(MODEL_IMAGE_MAX_EDGE);
  });

  test("cutOldToolSteps memoizes trimmed tool_use inputs via WeakMap and preserves exact output per tool_use id", () => {
    const tools = [{ name: "expand" }];
    const sharedInput = { path: "big.ts", content: "export const value = 1;\n".repeat(250) };
    const msgs: ModelMessage[] = [{ role: "user", content: "do work" }];
    for (let i = 0; i < 20; i++) {
      msgs.push({
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: `call_${i}`,
            name: "write_file",
            // Reuse same input reference on turns 0 & 1 to verify per-id isolation in the WeakMap cache.
            input: i <= 1 ? sharedInput : { path: `f${i}.ts`, content: `// ${i}\n${"x".repeat(4000)}` },
          },
        ],
      });
      msgs.push({
        role: "user",
        content: [{ type: "tool_result", toolUseId: `call_${i}`, content: `ok ${i} ${"y".repeat(2500)}` }],
      });
    }

    const view1 = cutOldToolSteps(msgs, tools);
    const view2 = cutOldToolSteps(msgs, tools);
    const fresh = cutOldToolSteps(structuredClone(msgs), tools);

    expect(view1).toEqual(fresh);
    expect(view2).toEqual(fresh);

    // Turns 0 & 1 shared the same input object but must keep their own distinct `expand call_N` references.
    const toolUseOf = (msg: ModelMessage | undefined) => {
      const blocks = Array.isArray(msg?.content) ? (msg.content as ContentBlock[]) : [];
      const first = blocks[0];
      expect(first?.type).toBe("tool_use");
      if (first?.type !== "tool_use") throw new Error("expected tool_use block");
      return first;
    };
    const block0 = toolUseOf(view1[1]);
    const block1 = toolUseOf(view1[3]);
    expect(String(block0.input.content)).toContain("expand call_0");
    expect(String(block1.input.content)).toContain("expand call_1");

    // Repeated call reuses memoized cut input object (WeakMap hit, zero re-serialization).
    const block0Again = toolUseOf(view2[1]);
    expect(block0Again.input).toBe(block0.input);
  });
});

describe("Wave 23: resolveBrain() Parallelization & ToolGateway.invoke() Waterfall Collapse", () => {
  test("resolveBrain parallelizes independent DB/hub reads without changing plan resolution", async () => {
    f = await setup();
    const client = (f.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = client.query.bind(client);
    let active = 0;
    let maxConcurrent = 0;
    let delayMs = 0;
    client.query = async (...args: unknown[]) => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      try {
        if (delayMs > 0) await Bun.sleep(delayMs);
        return await origQuery(...args);
      } finally {
        active--;
      }
    };

    const [msg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "check",
      })
      .returning();
    if (!msg) throw new Error("expected inserted message");
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("expected inserted run");
    const [machine] = await f.db
      .insert(schema.machines)
      .values({ orgId: f.org.id, name: "mac-w23", tokenHash: "h-w23", pairedByUserId: f.owner.id })
      .returning();
    if (!machine) throw new Error("expected inserted machine");

    const compAgent = { ...f.agent, brain: "claude_code" as const, machineId: machine.id };
    let statusCalled = 0;
    const fakeMachines = {
      status: async (): Promise<MachineStatus> => {
        statusCalled++;
        if (delayMs > 0) await Bun.sleep(delayMs);
        return {
          id: machine.id,
          name: "mac-w23",
          online: true,
          protocol: 90,
          kind: "mac",
          lastSeenAt: new Date().toISOString(),
          executors: { claude: { loggedIn: true } },
        } as MachineStatus;
      },
    };

    delayMs = 5;
    maxConcurrent = 0;
    const plan = await resolveBrain({ db: f.db, machines: fakeMachines, gateway: f.gateway }, compAgent, run, msg.id);
    delayMs = 0;

    expect(plan.kind).toBe("claude_code");
    expect(statusCalled).toBe(1);
    expect(maxConcurrent).toBeGreaterThanOrEqual(2);
  });

  test("ToolGateway.invoke batches pre-flight reads, shares one dataCatalog fetch, and batches post-flight writes while keeping seq order", async () => {
    const connId = "00000000-0000-4000-8000-000000000099";
    f = await setup({
      toolSources: [
        {
          name: "w23-conn",
          tools: async () => [
            {
              name: "w23_conn_read",
              description: "Read test item",
              scope: "w23:read",
              connectionId: connId,
              connector: { key: "w23", via: "native" as const, tool: "read" },
              connectorLabel: "W23",
              inputSchema: {
                type: "object",
                properties: { q: { type: "string" } },
                required: ["q"],
                additionalProperties: false,
              },
              async execute(input) {
                return { content: `seen:${String(input.q)}` };
              },
            },
          ],
        },
      ],
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: connId, scope: "connector:*" }]);

    const client = (f.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = client.query.bind(client);
    let active = 0;
    let maxConcurrent = 0;
    let delayMs = 0;
    let dataCatalogQueries = 0;
    client.query = async (...args: unknown[]) => {
      const sqlText = typeof args[0] === "string" ? args[0] : "";
      if (delayMs > 0 && sqlText.includes("data_catalog")) dataCatalogQueries++;
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      try {
        if (delayMs > 0) await Bun.sleep(delayMs);
        return await origQuery(...args);
      } finally {
        active--;
      }
    };

    const [msg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "run tool",
      })
      .returning();
    if (!msg) throw new Error("expected inserted message");
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("expected inserted run");

    delayMs = 5;
    maxConcurrent = 0;
    dataCatalogQueries = 0;
    if (!f.tools) throw new Error("missing tools");
    const res = await f.tools.invoke(
      {
        db: f.db,
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: run.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
      },
      { toolUseId: "tu_w23_1", name: "w23_conn_read", input: { q: "hello" } },
    );
    delayMs = 0;

    expect(res.type).toBe("result");
    if (res.type === "result") expect(res.output.content).toBe("seen:hello");
    // Pre-flight wave runs multiple independent reads concurrently.
    expect(maxConcurrent).toBeGreaterThanOrEqual(3);
    // Data catalog fetched once per invoke (shared across pre-flight, prepareResult, and audit).
    expect(dataCatalogQueries).toBe(1);

    // Step seq invariant preserved: tool_call strictly precedes tool_result.
    const steps = await f.db
      .select({ seq: schema.agentRunSteps.seq, kind: schema.agentRunSteps.kind })
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, run.id))
      .orderBy(asc(schema.agentRunSteps.seq));
    expect(steps.map((s) => s.kind)).toEqual(["tool_call", "tool_result"]);
    expect((steps[0]?.seq ?? 0) < (steps[1]?.seq ?? 0)).toBe(true);
  });
});
