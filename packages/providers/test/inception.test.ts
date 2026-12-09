import { expect, test } from "bun:test";
import { createModelProviders, MODEL_CATALOG, PROVIDERS } from "../src";

/**
 * Inception's Mercury as the navigator's first model (docs/adr/doug-0062-doug-server-browser.md, addendum
 * 2026-12-09): plain Chat Completions at Inception's address, thinking off with its own word, priced at its list.
 */

test("a call with no thinking asks Mercury for `instant`, at Inception's address, with the key as a bearer", async () => {
  const seen: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(url),
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    const sse = [
      'data: {"choices":[{"delta":{"content":"{\\"done\\":\\"ok\\"}"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":20}}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const original = globalThis.fetch;
  globalThis.fetch = fetchFake;
  try {
    const inception = createModelProviders().inception;
    const result = await inception?.stream(
      {
        model: "mercury-3",
        system: "s",
        messages: [{ role: "user", content: "page" }],
        maxTokens: 100,
        effort: "none",
      },
      { apiKey: "ik-test", onDelta() {} },
    );
    expect(result?.text).toBe('{"done":"ok"}');
  } finally {
    globalThis.fetch = original;
  }
  expect(seen[0]?.url).toBe("https://api.inceptionlabs.ai/v1/chat/completions");
  expect(seen[0]?.auth).toBe("Bearer ik-test");
  expect(seen[0]?.body).toMatchObject({ model: "mercury-3", reasoning_effort: "instant" });
});

test("Mercury 3 is Inception's, priced at its list, and offered to no picker", () => {
  expect(PROVIDERS.inception.baseURL).toBe("https://api.inceptionlabs.ai/v1");
  expect(MODEL_CATALOG["mercury-3"]).toMatchObject({
    provider: "inception",
    pick: false,
    prices: { input: 200, output: 700 },
  });
});
