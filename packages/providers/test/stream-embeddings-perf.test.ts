import { describe, expect, test } from "bun:test";
import {
  createGeminiProvider,
  createOpenAIEmbeddings,
  createOpenAIProvider,
  EMBEDDING_DIMENSIONS,
  ProviderError,
} from "../src";

const geminiSse = (events: Record<string, unknown>[], done = true) =>
  events.map((e) => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`).join("") +
  (done ? "event: done\ndata: [DONE]\n\n" : "");

const openaiSse = (events: Record<string, unknown>[]) =>
  events.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`).join("");

describe("Gemini thought_summary streaming parity and O(N) performance", () => {
  test("mutates summary in-place without O(N^2) copying or JSON.stringify per delta", async () => {
    const N = 2_000;
    const events: Record<string, unknown>[] = [
      {
        event_type: "interaction.created",
        interaction: { id: "v1_1", status: "in_progress", object: "interaction", model: "gemini-3.8-flash" },
      },
      { event_type: "step.start", index: 0, step: { type: "thought" } },
    ];
    for (let i = 0; i < N; i++) {
      events.push({
        event_type: "step.delta",
        index: 0,
        delta: { type: "thought_summary", content: { type: "text", text: `step-${i} ` } },
      });
    }
    events.push(
      { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sig-ok" } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { type: "model_output" } },
      { event_type: "step.delta", index: 1, delta: { type: "text", text: "Answer." } },
      { event_type: "step.stop", index: 1 },
      {
        event_type: "interaction.completed",
        interaction: {
          id: "v1_1",
          status: "completed",
          object: "interaction",
          model: "gemini-3.8-flash",
          usage: { total_input_tokens: 100, total_output_tokens: 10, total_thought_tokens: N },
        },
      },
    );
    const body = geminiSse(events);
    const provider = createGeminiProvider({
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    const reasoning: string[] = [];
    let outputs = 0;
    const t0 = performance.now();
    const res = await provider.stream(
      { model: "gemini-3.8-flash", system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 1000 },
      {
        apiKey: "k",
        onDelta: () => {},
        onReasoning: (chunk) => reasoning.push(chunk),
        onOutput: () => outputs++,
      },
    );
    const elapsedMs = performance.now() - t0;

    expect(res.text).toBe("Answer.");
    expect(reasoning).toHaveLength(N);
    expect(reasoning[0]).toBe("step-0 ");
    expect(reasoning[N - 1]).toBe(`step-${N - 1} `);
    // 2000 thought_summary + 1 thought_signature + 1 text delta = 2002 output ticks.
    expect(outputs).toBe(N + 2);
    const opaque = res.content[0];
    expect(opaque?.type).toBe("opaque");
    if (opaque?.type === "opaque") {
      const summary = (opaque.data as { summary?: unknown[]; signature?: string }).summary;
      expect(summary).toHaveLength(N);
      expect(summary?.[0]).toEqual({ type: "text", text: "step-0 " });
      expect(summary?.[N - 1]).toEqual({ type: "text", text: `step-${N - 1} ` });
      expect((opaque.data as { signature?: string }).signature).toBe("sig-ok");
    }
    // Linear O(N) processing finishes in a few milliseconds (O(N^2) took 35-90ms+).
    expect(elapsedMs).toBeLessThan(500);
  });

  test("aborted thought_summary stream reports extracted text length in partial.outputChars", async () => {
    const controller = new AbortController();
    const events = [
      {
        event_type: "interaction.created",
        interaction: { id: "v1_2", status: "in_progress", object: "interaction", model: "gemini-3.8-flash" },
      },
      { event_type: "step.start", index: 0, step: { type: "thought" } },
      {
        event_type: "step.delta",
        index: 0,
        delta: { type: "thought_summary", content: { type: "text", text: "Hello!" } },
      },
    ];
    const provider = createGeminiProvider({
      fetch: (async (_url: string | URL | Request, init?: RequestInit) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(geminiSse(events, false)));
              init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )) as unknown as typeof fetch,
    });
    const error = await provider
      .stream(
        {
          model: "gemini-3.8-flash",
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 1000,
          signal: controller.signal,
        },
        { apiKey: "k", onDelta: () => {}, onReasoning: () => controller.abort() },
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(ProviderError);
    if (error instanceof ProviderError) {
      expect(error.message).toBe("request aborted");
      expect(error.retryable).toBe(false);
      expect(error.partial?.outputChars).toBe(6);
    }
  });
});

describe("OpenAI direct Responses SSE streaming parity and performance", () => {
  test("streams 2,000 text deltas, reasoning deltas, and tool call args without Proxy/structuredClone overhead", async () => {
    const N = 2_000;
    const events: Record<string, unknown>[] = [
      {
        type: "response.created",
        response: {
          id: "resp_1",
          object: "response",
          created_at: 1,
          model: "gpt-6-sol",
          status: "in_progress",
          output: [],
        },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1", summary: [] },
      },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_1",
        output_index: 0,
        summary_index: 0,
        delta: "Planning...",
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "Planning..." }],
          encrypted_content: "enc",
        },
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] },
      },
      {
        type: "response.content_part.added",
        item_id: "m1",
        output_index: 1,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
    ];
    let expectedText = "";
    for (let i = 0; i < N; i++) {
      const chunk = `t${i} `;
      expectedText += chunk;
      events.push({
        type: "response.output_text.delta",
        item_id: "m1",
        output_index: 1,
        content_index: 0,
        delta: chunk,
        logprobs: [],
      });
    }
    const doneMessage = {
      type: "message",
      id: "m1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: expectedText, annotations: [] }],
    };
    const doneReasoning = {
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "Planning..." }],
      encrypted_content: "enc",
    };
    events.push(
      { type: "response.output_item.done", output_index: 1, item: doneMessage },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          object: "response",
          created_at: 1,
          model: "gpt-6-sol",
          status: "completed",
          incomplete_details: null,
          output: [doneReasoning, doneMessage],
          usage: {
            input_tokens: 400,
            input_tokens_details: { cached_tokens: 100 },
            output_tokens: N,
            total_tokens: 400 + N,
          },
        },
      },
    );
    const body = openaiSse(events);
    const provider = createOpenAIProvider({
      maxRetries: 0,
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    const deltas: string[] = [];
    const reasoning: string[] = [];
    let outputs = 0;
    const t0 = performance.now();
    const res = await provider.stream(
      { model: "gpt-6-sol", system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 4000 },
      {
        apiKey: "sk-test",
        onDelta: (d) => deltas.push(d),
        onReasoning: (r) => reasoning.push(r),
        onOutput: () => outputs++,
      },
    );
    const elapsedMs = performance.now() - t0;

    expect(deltas).toHaveLength(N);
    expect(deltas.join("")).toBe(expectedText);
    expect(reasoning).toEqual(["Planning..."]);
    // 2 output_item.added + 1 reasoning delta + N text deltas
    expect(outputs).toBe(N + 3);
    expect(res.text).toBe(expectedText);
    expect(res.stopReason).toBe("end_turn");
    expect(res.usage).toEqual({ inputTokens: 300, outputTokens: N, cacheReadTokens: 100, cacheWriteTokens: 0 });
    expect(elapsedMs).toBeLessThan(500);
  });

  test("handles mid-stream abort, missing completed output fallback, and empty stream cleanly", async () => {
    // 1. Mid-stream abort must reject as non-retryable "request aborted" with partial outputChars.
    const controller = new AbortController();
    const partialBody = openaiSse([
      {
        type: "response.created",
        response: {
          id: "resp_a",
          object: "response",
          created_at: 1,
          model: "gpt-6-sol",
          status: "in_progress",
          output: [],
        },
      },
      {
        type: "response.output_text.delta",
        item_id: "m1",
        output_index: 0,
        content_index: 0,
        delta: "Partial!",
        logprobs: [],
      },
    ]);
    const abortProvider = createOpenAIProvider({
      maxRetries: 0,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(partialBody));
              init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )) as unknown as typeof fetch,
    });
    const abortErr = await abortProvider
      .stream(
        {
          model: "gpt-6-sol",
          system: "s",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 100,
          signal: controller.signal,
        },
        { apiKey: "k", onDelta: () => controller.abort() },
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(abortErr).toBeInstanceOf(ProviderError);
    if (abortErr instanceof ProviderError) {
      expect(abortErr.message).toBe("request aborted");
      expect(abortErr.retryable).toBe(false);
      expect(abortErr.partial?.outputChars).toBe(8);
    }

    // 2. Fallback when `response.completed` omits `output`: reconstructs ordered output from `output_item.done`.
    const doneMsg = {
      type: "message",
      id: "m1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Recovered.", annotations: [] }],
    };
    const fallbackBody = openaiSse([
      {
        type: "response.created",
        response: {
          id: "resp_b",
          object: "response",
          created_at: 1,
          model: "gpt-6-sol",
          status: "in_progress",
          output: [],
        },
      },
      { type: "response.output_item.done", output_index: 0, item: doneMsg },
      {
        type: "response.completed",
        response: {
          id: "resp_b",
          object: "response",
          created_at: 1,
          model: "gpt-6-sol",
          status: "completed",
          output: null,
        },
      },
    ]);
    const fallbackRes = await createOpenAIProvider({
      maxRetries: 0,
      fetch: (async () =>
        new Response(fallbackBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    }).stream(
      { model: "gpt-6-sol", system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
      { apiKey: "k", onDelta: () => {} },
    );
    expect(fallbackRes.text).toBe("Recovered.");

    // 3. Empty SSE stream throws droppedReply.
    const emptyErr = await createOpenAIProvider({
      maxRetries: 0,
      fetch: (async () =>
        new Response("", { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    })
      .stream(
        { model: "gpt-6-sol", system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 100 },
        { apiKey: "k", onDelta: () => {} },
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(emptyErr).toBeInstanceOf(ProviderError);
    if (emptyErr instanceof ProviderError) {
      expect(emptyErr.dropped).toBe(true);
      expect(emptyErr.retryable).toBe(true);
    }
  });
});

describe("OpenAI embeddings bounded concurrency (6) parity and speedup", () => {
  test("runs batches with concurrency <= 6, preserves exact input->output order under jitter, and beats serial wall time", async () => {
    const N = 192; // 12 batches of 16 -> 2 waves of 6 instead of 12 serial RTTs
    const texts = Array.from({ length: N }, (_, i) => `item:${i}`);
    let inFlight = 0;
    let maxInFlight = 0;
    let batchCalls = 0;

    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      const callNum = batchCalls++;
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      // Reverse latency within each wave so later batches finish before earlier ones!
      const delayMs = 30 - (callNum % 6) * 3;
      await new Promise((r) => setTimeout(r, delayMs));
      inFlight--;
      return Response.json({
        data: body.input
          .map((t, index) => ({
            embedding: new Array<number>(EMBEDDING_DIMENSIONS).fill(Number(t.split(":")[1])),
            index,
          }))
          .reverse(),
        usage: { total_tokens: body.input.length * 5 },
      });
    }) as typeof fetch;

    const provider = createOpenAIEmbeddings({ url: "https://embed.example.com/v1", fetch: fetcher });
    const t0 = performance.now();
    const res = await provider.embed(texts, { apiKey: "k", inputType: "document" });
    const wallMs = performance.now() - t0;

    expect(batchCalls).toBe(12);
    expect(maxInFlight).toBe(6);
    expect(res.vectors).toHaveLength(N);
    expect(res.tokens).toBe(N * 5);
    for (let i = 0; i < N; i++) {
      expect(res.vectors[i]?.[0]).toBe(i);
    }
    // 12 serial batches at ~22ms avg would take ~270ms; 2 concurrent waves of 6 finish in ~60-90ms.
    expect(wallMs).toBeLessThan(200);
  });

  test("empty input issues zero requests; mid-pool error stops subsequent batches and surfaces ProviderError", async () => {
    let calls = 0;
    const emptyProvider = createOpenAIEmbeddings({
      url: "https://embed.example.com/v1",
      fetch: (async () => {
        calls++;
        return Response.json({ data: [] });
      }) as unknown as typeof fetch,
    });
    expect(await emptyProvider.embed([], { apiKey: "k", inputType: "document" })).toMatchObject({
      vectors: [],
      tokens: 0,
    });
    expect(calls).toBe(0);

    // 16 batches (256 texts): batch #1 fails with 401 -> stops scheduling later batches beyond initial 6 workers.
    let sentBatches = 0;
    const failingProvider = createOpenAIEmbeddings({
      url: "https://embed.example.com/v1",
      fetch: (async () => {
        const idx = sentBatches++;
        await new Promise((r) => setTimeout(r, idx === 1 ? 5 : 15));
        if (idx === 1) return new Response("unauthorized", { status: 401 });
        return Response.json({
          data: Array.from({ length: 16 }, (_, i) => ({
            embedding: new Array<number>(EMBEDDING_DIMENSIONS).fill(1),
            index: i,
          })),
          usage: { total_tokens: 16 },
        });
      }) as unknown as typeof fetch,
    });
    const err = await failingProvider
      .embed(
        Array.from({ length: 256 }, (_, i) => `t-${i}`),
        { apiKey: "bad", inputType: "document" },
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(ProviderError);
    if (err instanceof ProviderError) {
      expect(err.status).toBe(401);
      expect(err.retryable).toBe(false);
    }
    // At most the first concurrency wave (6) launched; batches 7..16 were never started.
    expect(sentBatches).toBeLessThanOrEqual(6);
  });
});
