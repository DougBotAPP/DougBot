import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createGeminiProvider, geminiRetryAt, ProviderError, providerCause } from "../src";

const now = Date.parse("2026-12-03T23:59:59.321Z");
beforeEach(() => setSystemTime(now));
afterEach(() => setSystemTime());

test("7236781406, 466b8cd811 keep the latest valid minimum across Gemini's words, RetryInfo and Retry-After", () => {
  for (const [words, seconds] of [
    ["", 0],
    ["Retry in 0.000000001s.", 1],
    ["Retry in 1250ms.", 2],
    ["Retry in 1s. Please retry in 2m.", 120],
    ["Retry in 2m. Please retry in 1s.", 120],
    ["Please retry in 59.01s.", 60],
    ["Retry in 1h2m3.3s.", 3724],
    ["Retry in 15h39m37s or upgrade your tier.", 56377],
  ] as const) {
    for (const delay of [0, 1, 59, 60, 61, 3724, 86400]) {
      const details = [{ retryDelay: "0s" }, { retryDelay: `${delay}s` }, { retryDelay: "0.001s" }];
      for (const after of [0, 1, 60, 3724, 86400]) {
        const date = Date.UTC(2026, 11, 3, 23, 59, 59 + after);
        for (const [header, at] of [
          [` ${after} `, now + after * 1000],
          [new Date(date).toUTCString(), date],
        ] as const) {
          const expected = Math.max(now + Math.max(seconds, delay, 1) * 1000, at);
          expect(geminiRetryAt(words, details, header, now)).toBe(expected);
          expect(geminiRetryAt(words, [...details, ...details].reverse(), header, now)).toBe(expected);
        }
      }
    }
  }
});

test("7236781406 unusable hints cannot erase a valid deadline or create one on their own", () => {
  for (const unit of ["1month", "2hits", "4msec", "5sometime", "6mslater"]) {
    expect(geminiRetryAt(`Retry in ${unit}`, [], null, now)).toBeUndefined();
  }
  for (const value of ["0", "-1", "1e2", "NaN", "2030 GMT", "8640000000000", "9".repeat(400)]) {
    const invalid = [null, {}, { retryDelay: `${value}s` }];
    const message = `Please retry in ${value}s.`;
    expect(geminiRetryAt(message, invalid, value, now)).toBeUndefined();
    expect(geminiRetryAt("Retry in 37.2s.", invalid, value, now)).toBe(now + 38_000);
    expect(geminiRetryAt(message, [...invalid, { retryDelay: "40s" }], value, now)).toBe(now + 40_000);
    expect(geminiRetryAt(message, invalid, "42", now)).toBe(now + 42_000);
  }
});

const transports = ["HTTP", "list", "error", "interaction.completed"] as const;
async function failure(transport: (typeof transports)[number], error: object, header: string, status = 429) {
  const http = transport === "HTTP" || transport === "list";
  const event =
    transport === "error"
      ? { event_type: transport, error }
      : { event_type: transport, interaction: { status: "failed", errors: [error] } };
  const body = http
    ? JSON.stringify(transport === "list" ? [{ error }] : { error })
    : `data: ${JSON.stringify(event)}\n\n`;
  const response = new Response(body, { status: http ? status : 200, headers: { "Retry-After": header } });
  const provider = createGeminiProvider({ fetch: Object.assign(async () => response, { preconnect() {} }) });
  const result = await provider
    .stream(
      { model: "gemini-3.8-flash", system: "", messages: [], maxTokens: 1 },
      { apiKey: "test", onDelta: () => {} },
    )
    .catch((error: unknown) => error);
  if (!(result instanceof ProviderError)) throw new Error(`Expected a Gemini error over ${transport}`);
  return result;
}

for (const transport of transports) {
  test(`7236781406, 466b8cd811 Gemini ${transport} separates temporary, daily and zero-tier limits`, async () => {
    for (const [code, reason, quotaId, kind] of [
      ["too_many_requests", "5 requests per minute", "RequestsPerMinute", "temporary"],
      ["rate_limit_exceeded", "20 requests per day", "RequestsPerMinute", "daily"],
      ["too_many_requests", "", "GenerateRequestsPerDayPerProjectPerModel-FreeTier", "daily"],
      ["quota_exceeded", "", "", "daily"],
      ["too_many_requests", "limit: 0 requests per day on Free Tier", "", "none"],
    ] as const) {
      for (const [words, retryDelay, header, seconds] of [
        ["", "0s", "0", 0],
        ["Please retry in 437.2ms.", "0s", "0", 1],
        ["Retry in 1m2.1s.", "60s", "61", 63],
        ["Retry in 1s.", "37.2s", "2", 38],
        ["Retry in 2s.", "1s", "90", 90],
      ] as const) {
        const message = `${reason}. ${words}`;
        const details = [{ retryDelay }, { violations: [{ quotaId }] }];
        const error = await failure(transport, { code, message, details }, header);
        expect(error).toMatchObject({ status: 429, retryable: true });
        expect(providerCause(error)).toBe(kind === "temporary" ? "rate_limit" : "daily_quota");
        const retryAt = seconds ? now + seconds * 1000 : undefined;
        expect(error.retryNotBefore).toBe(kind === "temporary" ? retryAt : undefined);
        if (kind === "temporary") expect(error.quota).toBeUndefined();
        if (kind === "daily") expect(error.quota).toEqual(retryAt ? { retryAt } : {});
        if (kind === "none") expect(error.quota).toEqual({ none: true });
      }
    }
  });
}

test("466b8cd811 malformed violation metadata cannot hide a valid 429 or its renewal", async () => {
  for (const violations of [42, {}, [null], [{ quotaId: {} }]]) {
    for (const daily of [false, true]) {
      const quotaId = daily ? "RequestsPerDay" : "RequestsPerMinute";
      const details = [{ violations }, { violations: [{ quotaId }] }];
      const error = await failure("list", { code: 429, details }, "30");
      expect(error.status).toBe(429);
      expect(error.retryNotBefore).toBe(daily ? undefined : now + 30_000);
      expect(error.quota).toEqual(daily ? { retryAt: now + 30_000 } : undefined);
    }
  }
});

test("an HTTP 503 before streaming respects the longest service delay without treating it as quota", async () => {
  for (const transport of ["HTTP", "list"] as const) {
    for (const [header, seconds] of [
      ["0", 8],
      ["9", 9],
    ] as const) {
      const error = await failure(
        transport,
        { message: "Retry in 4s.", details: [{ retryDelay: "7.5s" }] },
        header,
        503,
      );
      expect(error).toMatchObject({ status: 503, retryable: true });
      expect(error.retryNotBefore).toBe(now + seconds * 1000);
      expect(error.quota).toBeUndefined();
    }
    expect((await failure(transport, {}, "", 503)).retryNotBefore).toBeUndefined();
    expect((await failure(transport, {}, "9", 500)).retryNotBefore).toBeUndefined();
  }
});
