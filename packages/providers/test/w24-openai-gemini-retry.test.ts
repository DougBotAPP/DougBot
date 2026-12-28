import { describe, expect, test } from "bun:test";
import OpenAI from "openai";
import {
  createGeminiProvider,
  createMuseProvider,
  createOpenAIProvider,
  type ModelRequest,
  ProviderError,
} from "../src";
import { MAX_RETRY_SLEEP_MS, parseRetryAfterMs, retrySleepDelayMs, sseEvents } from "../src/sse";

const openaiSse = (events: Record<string, unknown>[], tail = "") =>
  events.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`).join("") + tail;

const openaiCompletedBody = (text = "Recovered.") => {
  const msg = {
    type: "message",
    id: "m1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const response = {
    id: "resp_1",
    object: "response",
    created_at: 1,
    model: "gpt-6-luna",
    status: "completed",
    incomplete_details: null,
    output: [msg],
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 10,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 110,
    },
  };
  return openaiSse([
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...msg, status: "in_progress", content: [] } },
    {
      type: "response.content_part.added",
      item_id: "m1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: "m1",
      output_index: 0,
      content_index: 0,
      delta: text,
      logprobs: [],
    },
    { type: "response.output_item.done", output_index: 0, item: msg },
    { type: "response.completed", response },
  ]);
};

const geminiCompletedBody = (text = "Recovered.") =>
  `${[
    {
      event_type: "interaction.created",
      interaction: { id: "v1_1", status: "in_progress", object: "interaction", model: "gemini-3.8-flash" },
    },
    { event_type: "step.start", index: 0, step: { type: "model_output" } },
    { event_type: "step.delta", index: 0, delta: { type: "text", text } },
    { event_type: "step.stop", index: 0 },
    {
      event_type: "interaction.completed",
      interaction: {
        id: "v1_1",
        status: "completed",
        object: "interaction",
        model: "gemini-3.8-flash",
        usage: { total_input_tokens: 100, total_cached_tokens: 0, total_output_tokens: 10 },
      },
    },
  ]
    .map((e) => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("")}event: done\ndata: [DONE]\n\n`;

const openaiReq = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "gpt-6-luna",
  system: "s",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 64,
  ...over,
});

const geminiReq = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "gemini-3.8-flash",
  system: "s",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 64,
  ...over,
});

const catchProviderError = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("Expected promise to reject");
    },
    (e: unknown) => {
      if (!(e instanceof ProviderError)) throw e;
      return e;
    },
  );

describe("zero runtime openai SDK import & direct SSE parsing", () => {
  test("openai.ts has zero runtime imports from the openai package", async () => {
    const source = await Bun.file(new URL("../src/openai.ts", import.meta.url)).text();
    const runtimeImports = new Bun.Transpiler({ loader: "ts" }).scanImports(source);
    const openaiRuntimeImports = runtimeImports.filter((i) => i.path === "openai" || i.path.startsWith("openai/"));
    expect(openaiRuntimeImports).toEqual([]);
  });

  test("sseEvents preserves event names across chunk splits, CRLF, and resets event name on empty blocks", async () => {
    const chunks = [
      "event: ping\r\n\r\n",
      "data: no-name\r",
      '\n\r\nevent:error\ndata: {"code":"server_',
      'error"}\n\nevent: done\ndata: [DONE]',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
        c.close();
      },
    });
    const out: { event: string | null; data: string }[] = [];
    for await (const frame of sseEvents(body)) out.push(frame);
    expect(out).toEqual([
      { event: null, data: "no-name" },
      { event: "error", data: '{"code":"server_error"}' },
      { event: "done", data: "[DONE]" },
    ]);
  });

  test("parseRetryAfterMs and retrySleepDelayMs enforce MAX_RETRY_SLEEP_MS = 1500ms", () => {
    const now = 1_700_000_000_000;
    expect(MAX_RETRY_SLEEP_MS).toBe(1500);
    expect(parseRetryAfterMs(new Headers({ "retry-after": "60" }), now)).toBe(60_000);
    expect(parseRetryAfterMs(new Headers({ "retry-after-ms": "250" }), now)).toBe(250);
    expect(parseRetryAfterMs(new Headers({ "retry-after": new Date(now + 10_000).toUTCString() }), now)).toBe(10_000);
    expect(parseRetryAfterMs(new Headers({ "retry-after": "2030 GMT" }), now)).toBeUndefined();
    expect(parseRetryAfterMs(new Headers({ "retry-after": "9".repeat(400) }), now)).toBeUndefined();

    expect(retrySleepDelayMs(0, 0, 60_000)).toBeNull();
    expect(retrySleepDelayMs(0, 0, 1501)).toBeNull();
    expect(retrySleepDelayMs(0, 0, 1500)).toBe(1500);
    expect(retrySleepDelayMs(1, 1000, 1000)).toBeNull();
    expect(retrySleepDelayMs(0, 0, 250)).toBe(250);
  });

  test("openai.ts streams reasoning deltas and reconstructs output from output_item.done when omitted in completed", async () => {
    const msg = {
      type: "message",
      id: "m1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Done.", annotations: [] }],
    };
    const body = openaiSse([
      {
        type: "response.created",
        response: { id: "r1", object: "response", created_at: 1, model: "gpt-6-sol", status: "in_progress" },
      },
      { type: "response.reasoning_summary_text.delta", delta: "Thinking..." },
      { type: "response.output_text.delta", delta: "Done." },
      { type: "response.output_item.done", output_index: 0, item: msg },
      {
        type: "response.completed",
        response: {
          id: "r1",
          object: "response",
          created_at: 1,
          model: "gpt-6-sol",
          status: "completed",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ]);
    const provider = createOpenAIProvider({
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    const deltas: string[] = [];
    const reasoning: string[] = [];
    let outputs = 0;
    const result = await provider.stream(openaiReq({ model: "gpt-6-sol", effort: "low" }), {
      apiKey: "k",
      onDelta: (d) => deltas.push(d),
      onReasoning: (r) => reasoning.push(r),
      onOutput: () => outputs++,
    });
    expect(deltas).toEqual(["Done."]);
    expect(reasoning).toEqual(["Thinking..."]);
    expect(outputs).toBe(2);
    expect(result.text).toBe("Done.");
  });
});

describe("OpenAI bounded fast transient retry & immediate failover", () => {
  test("429 with Retry-After: 60 bails immediately in < 10ms without sleeping (vs 60-120s SDK sleep)", async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60" },
      });
    }) as unknown as typeof fetch;

    const provider = createOpenAIProvider({ fetch: fetcher });
    const start = performance.now();
    const before = Date.now();
    const error = await catchProviderError(provider.stream(openaiReq(), { apiKey: "k", onDelta: () => {} }));
    const elapsedMs = performance.now() - start;

    expect(calls).toBe(1);
    expect(elapsedMs).toBeLessThan(10);
    expect(error).toMatchObject({ status: 429, retryable: true, message: "rate limited by provider" });
    expect(error.retryNotBefore).toBeGreaterThanOrEqual(before + 60_000);
  });

  test("429 with retry-after-ms > 1500ms or future HTTP-date bails immediately in < 10ms", async () => {
    for (const headers of [
      { "retry-after-ms": "2000" },
      { "retry-after": new Date(Date.now() + 30_000).toUTCString() },
    ]) {
      let calls = 0;
      const provider = createOpenAIProvider({
        fetch: (async () => {
          calls++;
          return new Response(JSON.stringify({ error: { message: "Slow down" } }), { status: 429, headers });
        }) as unknown as typeof fetch,
      });
      const start = performance.now();
      const error = await catchProviderError(provider.stream(openaiReq(), { apiKey: "k", onDelta: () => {} }));
      expect(calls).toBe(1);
      expect(performance.now() - start).toBeLessThan(10);
      expect(error.status).toBe(429);
    }
  });

  test("429 insufficient_quota and non-retryable 4xx bail immediately with 1 call (never sleep or retry)", async () => {
    const cases: [number, Record<string, unknown>][] = [
      [429, { error: { code: "insufficient_quota", message: "Add credit." } }],
      [400, { error: { code: "invalid_request_error", message: "bad input" } }],
      [401, { error: { code: "invalid_api_key", message: "bad key" } }],
      [403, { error: { code: "model_not_found", message: "denied" } }],
      [404, { error: { code: "not_found", message: "missing" } }],
    ];
    for (const [status, body] of cases) {
      let calls = 0;
      const provider = createOpenAIProvider({
        fetch: (async () => {
          calls++;
          return new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch,
      });
      const start = performance.now();
      const error = await catchProviderError(provider.stream(openaiReq(), { apiKey: "k", onDelta: () => {} }));
      expect(calls).toBe(1);
      expect(performance.now() - start).toBeLessThan(10);
      expect(error.retryable).toBe(false);
      expect(error.status).toBe(status);
    }
  });

  test("x-should-retry: false on 503 bails immediately", async () => {
    let calls = 0;
    const provider = createOpenAIProvider({
      fetch: (async () => {
        calls++;
        return new Response('{"error":{"message":"maintenance"}}', {
          status: 503,
          headers: { "x-should-retry": "false" },
        });
      }) as unknown as typeof fetch,
    });
    const start = performance.now();
    const error = await catchProviderError(provider.stream(openaiReq(), { apiKey: "k", onDelta: () => {} }));
    expect(calls).toBe(1);
    expect(performance.now() - start).toBeLessThan(10);
    expect(error.status).toBe(503);
  });

  test("transient 503 -> 200 SSE recovers cleanly in-process (and Muse inherits the same path)", async () => {
    let calls = 0;
    const provider = createOpenAIProvider({
      fetch: (async () => {
        calls++;
        if (calls === 1) return new Response("Service Unavailable", { status: 503 });
        return new Response(openaiCompletedBody("Recovered OpenAI"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch,
    });
    const deltas: string[] = [];
    const result = await provider.stream(openaiReq(), { apiKey: "k", onDelta: (d) => deltas.push(d) });
    expect(calls).toBe(2);
    expect(deltas).toEqual(["Recovered OpenAI"]);
    expect(result.text).toBe("Recovered OpenAI");

    let museCalls = 0;
    const muse = createMuseProvider({
      fetch: (async () => {
        museCalls++;
        if (museCalls === 1) return new Response("Bad Gateway", { status: 502 });
        return new Response(openaiCompletedBody("Recovered Muse"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch,
    });
    const museResult = await muse.stream(openaiReq({ model: "muse-ember-1.1" }), { apiKey: "k", onDelta: () => {} });
    expect(museCalls).toBe(2);
    expect(museResult.text).toBe("Recovered Muse");
  });

  test("short retry-after-ms (<= 1500ms) and pre-stream network errors recover cleanly", async () => {
    let calls = 0;
    const provider = createOpenAIProvider({
      fetch: (async () => {
        calls++;
        if (calls === 1) throw new TypeError("fetch failed");
        if (calls === 2) {
          return new Response(JSON.stringify({ error: { message: "brief burst" } }), {
            status: 429,
            headers: { "retry-after-ms": "20" },
          });
        }
        return new Response(openaiCompletedBody("After 2 retries"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch,
    });
    const result = await provider.stream(openaiReq(), { apiKey: "k", onDelta: () => {} });
    expect(calls).toBe(3);
    expect(result.text).toBe("After 2 retries");
  });

  test("cumulative sleep budget never exceeds MAX_RETRY_SLEEP_MS (1500ms)", async () => {
    let calls = 0;
    const provider = createOpenAIProvider({
      fetch: (async () => {
        calls++;
        return new Response(JSON.stringify({ error: { message: "burst" } }), {
          status: 429,
          headers: { "retry-after-ms": "800" },
        });
      }) as unknown as typeof fetch,
    });
    const start = performance.now();
    const error = await catchProviderError(provider.stream(openaiReq(), { apiKey: "k", onDelta: () => {} }));
    const elapsedMs = performance.now() - start;
    // Attempt 0 sleeps 800ms -> Attempt 1 sees 800 + 800 = 1600 > 1500 -> bails immediately!
    expect(calls).toBe(2);
    expect(elapsedMs).toBeGreaterThanOrEqual(750);
    expect(elapsedMs).toBeLessThan(1200);
    expect(error.status).toBe(429);
  });

  test("mid-stream error after reading = true is NEVER retried (zero duplicate tokens)", async () => {
    let calls = 0;
    const begun = openaiSse([
      {
        type: "response.created",
        response: { id: "r1", object: "response", status: "in_progress", output: [] },
      },
      { type: "response.output_text.delta", delta: "Token1" },
    ]);
    const provider = createOpenAIProvider({
      fetch: (async () => {
        calls++;
        let sent = false;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              if (!sent) {
                sent = true;
                c.enqueue(new TextEncoder().encode(begun));
              } else {
                c.error(new TypeError("ECONNRESET"));
              }
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as unknown as typeof fetch,
    });
    const deltas: string[] = [];
    const error = await catchProviderError(
      provider.stream(openaiReq(), { apiKey: "k", onDelta: (d) => deltas.push(d) }),
    );
    expect(calls).toBe(1);
    expect(deltas).toEqual(["Token1"]);
    expect(error.dropped).toBe(true);
    expect(error.retryable).toBe(true);
    expect(error.partial?.outputChars).toBe(6);
  });

  test("AbortSignal cancels immediately during backoff sleep without sending another request", async () => {
    let calls = 0;
    const controller = new AbortController();
    const provider = createOpenAIProvider({
      fetch: (async () => {
        calls++;
        setTimeout(() => controller.abort(), 20);
        return new Response(JSON.stringify({ error: { message: "burst" } }), {
          status: 429,
          headers: { "retry-after-ms": "1400" },
        });
      }) as unknown as typeof fetch,
    });
    const start = performance.now();
    const error = await catchProviderError(
      provider.stream(openaiReq({ signal: controller.signal }), { apiKey: "k", onDelta: () => {} }),
    );
    const elapsedMs = performance.now() - start;
    expect(calls).toBe(1);
    expect(elapsedMs).toBeLessThan(150);
    expect(error).toMatchObject({ message: "request aborted", retryable: false });
  });

  test("pre-aborted signal makes zero HTTP calls and exhausted 503 retries stop after maxRetries", async () => {
    let abortedCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedErr = await catchProviderError(
      createOpenAIProvider({
        fetch: (async () => {
          abortedCalls++;
          return new Response("", { status: 200 });
        }) as unknown as typeof fetch,
      }).stream(openaiReq({ signal: preAborted.signal }), { apiKey: "k", onDelta: () => {} }),
    );
    expect(abortedCalls).toBe(0);
    expect(abortedErr).toMatchObject({ message: "request aborted", retryable: false });

    let exhaustedCalls = 0;
    const start = performance.now();
    const exhaustedErr = await catchProviderError(
      createOpenAIProvider({
        fetch: (async () => {
          exhaustedCalls++;
          return new Response("down", { status: 503 });
        }) as unknown as typeof fetch,
      }).stream(openaiReq(), { apiKey: "k", onDelta: () => {} }),
    );
    expect(exhaustedCalls).toBe(3);
    expect(performance.now() - start).toBeLessThan(1500);
    expect(exhaustedErr).toMatchObject({ status: 503, retryable: true, message: "provider error" });
  });
});

describe("Gemini bounded fast transient retry & immediate failover", () => {
  test("transient 503 -> 200 SSE recovers cleanly in-process without outbox round trip", async () => {
    let calls = 0;
    const provider = createGeminiProvider({
      fetch: (async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { code: "service_unavailable", message: "blip" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(geminiCompletedBody("Recovered Gemini"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch,
    });
    const deltas: string[] = [];
    const result = await provider.stream(geminiReq(), { apiKey: "k", onDelta: (d) => deltas.push(d) });
    expect(calls).toBe(2);
    expect(deltas).toEqual(["Recovered Gemini"]);
    expect(result.text).toBe("Recovered Gemini");
  });

  test("pre-stream network error -> 500 -> 200 SSE recovers on retry 2", async () => {
    let calls = 0;
    const provider = createGeminiProvider({
      fetch: (async () => {
        calls++;
        if (calls === 1) throw new TypeError("ECONNRESET");
        if (calls === 2) return new Response(JSON.stringify({ error: { code: "api_error" } }), { status: 500 });
        return new Response(geminiCompletedBody("After 2 Gemini retries"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch,
    });
    const result = await provider.stream(geminiReq(), { apiKey: "k", onDelta: () => {} });
    expect(calls).toBe(3);
    expect(result.text).toBe("After 2 Gemini retries");
  });

  test("429/503 with Retry-After > 1500ms, spent daily quota, and 4xx bail immediately in < 10ms", async () => {
    const cases: { status: number; body: unknown; headers?: Record<string, string> }[] = [
      { status: 429, body: { error: { code: "rate_limit_exceeded" } }, headers: { "retry-after": "60" } },
      { status: 503, body: { error: { code: "service_unavailable" } }, headers: { "retry-after": "30" } },
      {
        status: 429,
        body: { error: { code: "too_many_requests", message: "Please retry in 37.2s." } },
      },
      {
        status: 429,
        body: { error: { code: "quota_exceeded", message: "limit: 20 requests per day on Free Tier" } },
      },
      {
        status: 429,
        body: { error: { code: "too_many_requests", message: "(limit: 0 requests per day on Free Tier)." } },
      },
      { status: 400, body: { error: { code: "invalid_argument", message: "bad" } } },
      { status: 401, body: { error: { code: "authentication" } } },
      { status: 403, body: { error: { code: "permission_denied" } } },
      { status: 404, body: { error: { code: "not_found" } } },
    ];
    for (const c of cases) {
      let calls = 0;
      const provider = createGeminiProvider({
        fetch: (async () => {
          calls++;
          return new Response(JSON.stringify(c.body), { status: c.status, headers: c.headers });
        }) as unknown as typeof fetch,
      });
      const start = performance.now();
      const error = await catchProviderError(provider.stream(geminiReq(), { apiKey: "k", onDelta: () => {} }));
      expect(calls).toBe(1);
      expect(performance.now() - start).toBeLessThan(10);
      expect(error.status).toBe(c.status);
    }
  });

  test("mid-stream error after reading = true is NEVER retried (zero duplicate tokens)", async () => {
    let calls = 0;
    const begun =
      `event: interaction.created\ndata: ${JSON.stringify({ event_type: "interaction.created", interaction: { id: "v1", status: "in_progress", model: "gemini-3.8-flash" } })}\n\n` +
      `event: step.start\ndata: ${JSON.stringify({ event_type: "step.start", index: 0, step: { type: "model_output" } })}\n\n` +
      `event: step.delta\ndata: ${JSON.stringify({ event_type: "step.delta", index: 0, delta: { type: "text", text: "Half" } })}\n\n`;
    const provider = createGeminiProvider({
      fetch: (async () => {
        calls++;
        let sent = false;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              if (!sent) {
                sent = true;
                c.enqueue(new TextEncoder().encode(begun));
              } else {
                c.error(new TypeError("terminated"));
              }
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as unknown as typeof fetch,
    });
    const deltas: string[] = [];
    const error = await catchProviderError(
      provider.stream(geminiReq(), { apiKey: "k", onDelta: (d) => deltas.push(d) }),
    );
    expect(calls).toBe(1);
    expect(deltas).toEqual(["Half"]);
    expect(error.dropped).toBe(true);
    expect(error.partial?.outputChars).toBe(4);
  });

  test("AbortSignal cancels immediately during backoff sleep without sending another request", async () => {
    let calls = 0;
    const controller = new AbortController();
    const provider = createGeminiProvider({
      fetch: (async () => {
        calls++;
        setTimeout(() => controller.abort(), 20);
        return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), {
          status: 429,
          headers: { "retry-after-ms": "1400" },
        });
      }) as unknown as typeof fetch,
    });
    const start = performance.now();
    const error = await catchProviderError(
      provider.stream(geminiReq({ signal: controller.signal }), { apiKey: "k", onDelta: () => {} }),
    );
    const elapsedMs = performance.now() - start;
    expect(calls).toBe(1);
    expect(elapsedMs).toBeLessThan(150);
    expect(error).toMatchObject({ message: "request aborted", retryable: false });
  });

  test("pre-aborted signal makes zero HTTP calls and exhausted 503 retries stop after maxRetries", async () => {
    let abortedCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedErr = await catchProviderError(
      createGeminiProvider({
        fetch: (async () => {
          abortedCalls++;
          return new Response("", { status: 200 });
        }) as unknown as typeof fetch,
      }).stream(geminiReq({ signal: preAborted.signal }), { apiKey: "k", onDelta: () => {} }),
    );
    expect(abortedCalls).toBe(0);
    expect(abortedErr).toMatchObject({ message: "request aborted", retryable: false });

    let exhaustedCalls = 0;
    const start = performance.now();
    const exhaustedErr = await catchProviderError(
      createGeminiProvider({
        fetch: (async () => {
          exhaustedCalls++;
          return new Response(JSON.stringify({ error: { code: "service_unavailable" } }), { status: 503 });
        }) as unknown as typeof fetch,
      }).stream(geminiReq(), { apiKey: "k", onDelta: () => {} }),
    );
    expect(exhaustedCalls).toBe(3);
    expect(performance.now() - start).toBeLessThan(1500);
    expect(exhaustedErr).toMatchObject({ status: 503, retryable: true, message: "provider error" });
  });
});

describe("BEFORE vs AFTER benchmark: OpenAI SDK vs direct fetch + SSE", () => {
  test("direct fetch + SSE beats per-call OpenAI SDK on streaming latency and 429 failover", async () => {
    const body = openaiCompletedBody("Benchmark reply payload with realistic text.");
    const okFetch = (async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;

    const iterations = 100;
    // Warmup both paths so JIT compilation does not skew measurements.
    const directProvider = createOpenAIProvider({ fetch: okFetch, maxRetries: 0 });
    for (let i = 0; i < 10; i++) {
      const sdk = new OpenAI({ apiKey: "sk-bench", maxRetries: 0, fetch: okFetch });
      const s = sdk.responses.stream({ model: "gpt-6-luna", input: "hi", store: false });
      await s.finalResponse();
      await directProvider.stream(openaiReq(), { apiKey: "sk-bench", onDelta: () => {} });
    }

    const sdkStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      const sdk = new OpenAI({ apiKey: "sk-bench", maxRetries: 0, fetch: okFetch });
      const s = sdk.responses.stream({ model: "gpt-6-luna", input: "hi", store: false });
      await s.finalResponse();
    }
    const sdkMs = performance.now() - sdkStart;

    const directStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      await directProvider.stream(openaiReq(), { apiKey: "sk-bench", onDelta: () => {} });
    }
    const directMs = performance.now() - directStart;

    // 429 insufficient_quota BEFORE (OpenAI SDK maxRetries=2 sleeps and retries twice) vs AFTER (direct fetch bails immediately).
    let sdkQuotaCalls = 0;
    const quotaFetchSdk = (async () => {
      sdkQuotaCalls++;
      return new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "No credit" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const sdkQuotaStart = performance.now();
    await new OpenAI({ apiKey: "sk-bench", maxRetries: 2, fetch: quotaFetchSdk }).responses
      .stream({ model: "gpt-6-luna", input: "hi", store: false })
      .finalResponse()
      .catch(() => {});
    const sdkQuotaMs = performance.now() - sdkQuotaStart;

    let directQuotaCalls = 0;
    const quotaFetchDirect = (async () => {
      directQuotaCalls++;
      return new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "No credit" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const directQuotaStart = performance.now();
    await createOpenAIProvider({ fetch: quotaFetchDirect, maxRetries: 2 })
      .stream(openaiReq(), { apiKey: "sk-bench", onDelta: () => {} })
      .catch(() => {});
    const directQuotaMs = performance.now() - directQuotaStart;

    console.info(
      `[bench] 100x stream: OpenAI SDK=${sdkMs.toFixed(2)}ms (${(sdkMs / iterations).toFixed(3)}ms/call) vs direct=${directMs.toFixed(2)}ms (${(directMs / iterations).toFixed(3)}ms/call) (${(sdkMs / directMs).toFixed(1)}x faster)`,
    );
    console.info(
      `[bench] 429 insufficient_quota failover: OpenAI SDK=${sdkQuotaMs.toFixed(1)}ms (${sdkQuotaCalls} calls) vs direct=${directQuotaMs.toFixed(2)}ms (${directQuotaCalls} call)`,
    );

    expect(directMs).toBeLessThan(sdkMs);
    expect(sdkQuotaCalls).toBe(3);
    expect(directQuotaCalls).toBe(1);
    expect(directQuotaMs).toBeLessThan(10);
    expect(sdkQuotaMs).toBeGreaterThan(500);
  });
});
