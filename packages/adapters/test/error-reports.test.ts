import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import type { Event } from "@sentry/core";
import {
  createErrorReporter,
  hermesStackFrame,
  hermesStackLineParser,
  noErrorReports,
  parseSentryDsn,
  parseStackFrames,
  sendSignal,
} from "../src/error-reports";
import { scrubBreadcrumb, scrubEvent, scrubText, urlPattern } from "../src/error-scrub";

const ORG_ID = "0b0e5b55-7e6c-4b51-9c3c-2f1d8f5a7c01";
/** Shaped like a person's id from Better Auth: 32 letters and digits. */
const USER_ID = "notarealuseridnotarealuserid0001";
const DSN = "https://public@example.invalid/1";
/** What must never leave in a report. */
const PRIVATE = [
  "ana@example.com",
  "Ana Souza",
  "sk-ant-api03-notarealkeynotarealkey",
  "Bearer notarealtoken123",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbmEifQ.c2lnbmF0dXJlbm90cmVhbA",
  "session_token=abc",
  "203.0.113.9",
  "the message she wrote",
  "invitetokennotarealinvitetoken0",
];

describe("scrubbing (ADR 0104)", () => {
  test("an event with an email, a token, a cookie and a body comes out with none of them, its ids and route kept", () => {
    const event: Event = {
      message: "failed for ana@example.com",
      exception: {
        values: [
          {
            type: "Error",
            value:
              "refused Bearer notarealtoken123 for ana@example.com (sk-ant-api03-notarealkeynotarealkey, eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbmEifQ.c2lnbmF0dXJlbm90cmVhbA) from 203.0.113.9",
            stacktrace: { frames: [{ filename: "app.js", function: "send", vars: { body: "the message she wrote" } }] },
          },
        ],
      },
      request: {
        method: "POST",
        url: `https://app.example.com/api/app/organizations/${ORG_ID}/invite/invitetokennotarealinvitetoken0?email=ana@example.com`,
        headers: {
          Cookie: "session_token=abc",
          Authorization: "Bearer notarealtoken123",
          "User-Agent": "Mozilla/5.0",
        },
        cookies: { session_token: "abc" },
        data: { text: "the message she wrote" },
        query_string: "email=ana@example.com",
      },
      user: { id: "user-1", email: "ana@example.com", username: "Ana Souza", ip_address: "203.0.113.9" },
      extra: { body: "the message she wrote" },
      server_name: "Ana Souza's MacBook",
      contexts: { response: { status_code: 500, headers: { "set-cookie": "session_token=abc" } } },
      tags: { org_id: ORG_ID, note: "ana@example.com" },
      breadcrumbs: [
        { category: "console", message: "the message she wrote" },
        {
          category: "fetch",
          data: {
            method: "POST",
            url: `/api/app/organizations/${ORG_ID}/messages?q=the message she wrote`,
            status_code: 500,
            body: "the message she wrote",
          },
        },
        { category: "ui.click", message: 'button.send[aria-label="Ana Souza"]' },
      ],
    };
    const clean = scrubEvent(event);
    const text = JSON.stringify(clean);
    for (const value of PRIVATE) expect(text).not.toContain(value);
    expect(clean.user).toEqual({ id: "user-1" });
    expect(clean.request).toEqual({
      method: "POST",
      url: "https://app.example.com/api/app/organizations/:id/invite/:id",
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    expect(clean.tags).toEqual({ org_id: ORG_ID, note: "[email]" });
    expect(clean.breadcrumbs).toEqual([
      { category: "fetch", data: { method: "POST", url: "/api/app/organizations/:id/messages", status_code: 500 } },
      { category: "ui.click", message: "button.send", data: {} },
    ]);
  });

  test("breadcrumbs: console lines go, a navigation keeps only its route", () => {
    expect(scrubBreadcrumb({ category: "console", message: "hi" })).toBeNull();
    expect(
      scrubBreadcrumb({ category: "navigation", data: { from: `/org/${ORG_ID}/c/x?draft=1`, to: "/login#t" } }),
    ).toEqual({ category: "navigation", data: { from: "/org/:id/c/x", to: "/login" } });
    expect(urlPattern("https://user:pass@app.example.com/api/x")).toBe("https://app.example.com/api/x");
  });

  test("an IPv6 address in any form is masked, and a name people chose in a path is an id", () => {
    expect(scrubText("from 2001:db8::1, fe80::1%en0 and 2804:14c:5b73:8f00::1a2b at 12:30:45")).toBe(
      "from [ip], [ip] and [ip] at 12:30:45",
    );
    expect(urlPattern(`https://app.example.com/org/${ORG_ID}/wiki/demissao-ana-souza`)).toBe(
      "https://app.example.com/org/:id/wiki/:id",
    );
    expect(urlPattern(`/api/app/organizations/${ORG_ID}/wiki/pages/demissao-ana-souza/history`)).toBe(
      "/api/app/organizations/:id/wiki/pages/:id/history",
    );
    expect(urlPattern(`/api/app/organizations/${ORG_ID}/skills/${ORG_ID}/files/ana-souza.md`)).toBe(
      "/api/app/organizations/:id/skills/:id/files/:id",
    );
  });
});

/** A reporter whose server is a fake `fetch` that keeps every envelope it is sent. */
async function reporterToFakeServer(
  from: { platform?: string; runtime: { name: string }; dsn?: string } = { runtime: { name: "bun" } },
) {
  const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const rawHeaders = init?.headers;
    const headers: Record<string, string> =
      rawHeaders instanceof Headers
        ? Object.fromEntries(rawHeaders.entries())
        : Array.isArray(rawHeaders)
          ? Object.fromEntries(rawHeaders)
          : { ...(rawHeaders as Record<string, string> | undefined) };
    sent.push({ url: String(url), body: String(init?.body), headers });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const reporter = await createErrorReporter({
    dsn: DSN,
    environment: "staging",
    release: "2026.10.31.4",
    fetch: fake,
    ...from,
  });
  return { reporter, sent };
}

/** The event of an envelope: its third line, after the envelope's header and the item's. */
const eventOf = (body: string) => JSON.parse(body.split("\n")[2] ?? "{}");

describe("DSN parsing", () => {
  test("parses standard, secret, custom-port and path-prefixed DSNs", () => {
    expect(parseSentryDsn("https://abc123@sentry.example.com/42")).toEqual({
      dsn: "https://abc123@sentry.example.com/42",
      envelopeUrl: "https://sentry.example.com/api/42/envelope/",
      publicKey: "abc123",
      projectId: "42",
    });
    expect(parseSentryDsn("http://pub:sec@localhost:9000/prefix/sub/7/")).toEqual({
      dsn: "http://pub:sec@localhost:9000/prefix/sub/7/",
      envelopeUrl: "http://localhost:9000/prefix/sub/api/7/envelope/",
      publicKey: "pub",
      secretKey: "sec",
      projectId: "7",
    });
  });

  test("rejects malformed, non-HTTP(S), keyless or non-numeric project DSNs", () => {
    for (const bad of [
      "",
      "not-a-url",
      "ftp://key@example.com/1",
      "https://example.com/1",
      "https://key@example.com/",
      "https://key@example.com/not-a-number",
    ]) {
      expect(parseSentryDsn(bad)).toBeNull();
    }
  });
});

describe("the reporter", () => {
  test("without a valid DSN nothing is reported and the module pulls no runtime Sentry SDK", async () => {
    expect(await createErrorReporter({ environment: "production", release: "1", runtime: { name: "bun" } })).toBe(
      noErrorReports,
    );
    expect(
      await createErrorReporter({
        dsn: "not-a-dsn",
        environment: "production",
        release: "1",
        runtime: { name: "bun" },
      }),
    ).toBe(noErrorReports);
    expect(noErrorReports.capture(new Error("x"))).toBeUndefined();
    const source = readFileSync(join(import.meta.dir, "../src/error-reports.ts"), "utf8");
    expect(source).not.toContain('import("@sentry/core")');
    expect(source).not.toMatch(/import\s+(?!type\b)[^;]+from\s+["']@sentry\//);
  });

  test("with one, a report reaches the server scrubbed, with its release, environment and tags", async () => {
    const { reporter, sent } = await reporterToFakeServer();
    const id = reporter.capture(
      new Error("refused Bearer notarealtoken123 for ana@example.com"),
      {
        org_id: ORG_ID,
        user_id: USER_ID,
        route: "/api/app/organizations/:orgId/messages",
        status: 500,
        log: `refused ${"notarealtoken".repeat(3)}`,
        empty: undefined,
      },
      true,
    );
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await reporter.flush(2000)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://example.invalid/api/1/envelope/");
    expect(sent[0]?.headers["Content-Type"]).toBe("application/x-sentry-envelope");
    expect(sent[0]?.headers["X-Sentry-Auth"]).toContain("sentry_version=7");
    expect(sent[0]?.headers["X-Sentry-Auth"]).toContain("sentry_key=public");
    const body = sent[0]?.body ?? "";
    const lines = body.split("\n");
    expect(lines).toHaveLength(3);
    const envelopeHeader = JSON.parse(lines[0] ?? "{}");
    const itemHeader = JSON.parse(lines[1] ?? "{}");
    expect(envelopeHeader).toMatchObject({ event_id: id, dsn: DSN });
    expect(typeof envelopeHeader.sent_at).toBe("string");
    expect(itemHeader).toEqual({ type: "event", length: Buffer.byteLength(lines[2] ?? "", "utf8") });
    for (const value of PRIVATE) expect(body).not.toContain(value);
    const event = eventOf(body);
    expect(event).toMatchObject({
      event_id: id,
      release: "2026.10.31.4",
      environment: "staging",
      platform: "node",
      contexts: { runtime: { name: "bun" } },
      // The ids as they are, a token in free text masked.
      tags: {
        org_id: ORG_ID,
        user_id: USER_ID,
        route: "/api/app/organizations/:orgId/messages",
        status: "500",
        log: "refused [token]",
      },
      exception: {
        values: [{ type: "Error", value: "refused Bearer *** for [email]", mechanism: { handled: false } }],
      },
    });
    expect(event.tags.empty).toBeUndefined();
    expect(event.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0);
  });

  test("the phone app's reports say what runs them, scrubbed the same", async () => {
    const { reporter, sent } = await reporterToFakeServer({ platform: "javascript", runtime: { name: "android" } });
    reporter.capture(new Error("for ana@example.com"), { view: "computer", page_ready: false });
    expect(await reporter.flush(2000)).toBe(true);
    expect(eventOf(sent[0]?.body ?? "")).toMatchObject({
      platform: "javascript",
      contexts: { runtime: { name: "android" } },
      tags: { view: "computer", page_ready: "false" },
      exception: { values: [{ value: "for [email]" }] },
    });
  });

  test("a failed query is reported with its SQL and its cause, never the values it was given", async () => {
    const { db, close } = await createTestDatabase();
    try {
      const failed = await db
        .execute(sql`select ${"Ana Souza"} as name, ${"the message she wrote"} as body, 1 / 0 as broken`)
        .catch((error: unknown) => error);
      // Drizzle's message holds every value of the query: what the scrubber cuts.
      expect(String(failed)).toContain("params: Ana Souza,the message she wrote");
      const { reporter, sent } = await reporterToFakeServer();
      reporter.capture(failed);
      expect(await reporter.flush(2000)).toBe(true);
      const body = sent[0]?.body ?? "";
      for (const value of PRIVATE) expect(body).not.toContain(value);
      expect(eventOf(body).exception.values.map((e: { value: string }) => e.value)).toEqual([
        "division by zero",
        "Failed query: select $1 as name, $2 as body, 1 / 0 as broken\nparams: [removed]",
      ]);
    } finally {
      await close();
    }
    // A fresh database runs every migration first, which passes 5 s on a busy CI runner.
  }, 30_000);
});

describe("breadcrumbs of what a person was doing (ADR 0104's addendum of 2026-11-29)", () => {
  test("a screen keeps its route's pattern, a component and an action lose what people wrote", () => {
    const clean = scrubBreadcrumb({
      category: "ui.action",
      data: {
        screen: `/org/${ORG_ID}/chat/42?draft=${encodeURIComponent("the message she wrote")}`,
        component: "HomeWidgets ana@example.com",
        action: `menu:open ${"notarealtoken".repeat(3)}`,
        // Nothing else rides along: a body, a person's name, a number someone forgot to make a string of.
        body: "the message she wrote",
        name: "Ana Souza",
        count: 42,
      },
    });
    expect(clean).toEqual({
      category: "ui.action",
      message: undefined,
      data: {
        screen: "/org/:id/chat/:id",
        component: "HomeWidgets [email]",
        action: "menu:open [token]",
      },
    });
  });

  test("a named field that isn't a string is dropped, not sent as an object", () => {
    const clean = scrubBreadcrumb({
      category: "ui.screen",
      data: { screen: { path: "/chat/1" } as unknown as string, component: ["A", "B"] as unknown as string },
    });
    expect(clean).toEqual({ category: "ui.screen", message: undefined, data: {} });
  });

  test("an empty string is left out", () => {
    expect(scrubBreadcrumb({ category: "ui.screen", data: { screen: "", component: "" } })).toEqual({
      category: "ui.screen",
      message: undefined,
      data: {},
    });
  });

  test("an email inside a screen path is still masked even if callers bypass `breadcrumbs.ts`", () => {
    const clean = scrubBreadcrumb({
      category: "ui.screen",
      data: { screen: "/chat/ana@example.com" },
    });
    expect(clean?.data?.screen).not.toContain("ana@example.com");
    expect(clean?.data?.screen).toBe("/chat/[email]");
  });
});

describe("Hermes stack lines (ADR 0104's addendum of 2026-11-29)", () => {
  test("a release build's `address at` frames become a file, a line and a column", () => {
    // The shape Hermes writes in a release bundle, with and without a function name.
    expect(hermesStackFrame("    at doWork (address at index.ios.bundle:1:23456)")).toEqual({
      filename: "index.ios.bundle",
      function: "doWork",
      lineno: 1,
      colno: 23456,
    });
    expect(hermesStackFrame("    at (address at index.ios.bundle:1:234)")).toEqual({
      filename: "index.ios.bundle",
      lineno: 1,
      colno: 234,
    });
    // A dev bundle's URL: the query is dropped so the frame matches the one source map.
    expect(hermesStackFrame("    at fn (http://127.0.0.1:8081/index.bundle?platform=ios&dev=true:812:99)")).toEqual({
      filename: "http://127.0.0.1:8081/index.bundle",
      function: "fn",
      lineno: 812,
      colno: 99,
    });
  });

  test("`name@file:line:col`, and the Node/V8 line that follows, both read", () => {
    expect(hermesStackFrame("    fn@app:///index.ios.bundle:1:234")).toEqual({
      filename: "app:///index.ios.bundle",
      function: "fn",
      lineno: 1,
      colno: 234,
    });
    const frames = parseStackFrames(
      [
        "Error: boom",
        "    at send (/app/packages/engine/src/executor.ts:120:9)",
        "    at doWork (address at index.ios.bundle:1:23456)",
      ].join("\n"),
    );
    // Outermost first, crash site last, as Sentry keeps them.
    expect(frames.map((f) => ({ file: f.filename, line: f.lineno, col: f.colno }))).toEqual([
      { file: "index.ios.bundle", line: 1, col: 23456 },
      { file: "/app/packages/engine/src/executor.ts", line: 120, col: 9 },
    ]);
  });

  test("a line that is not a frame is left to the next parser", () => {
    for (const line of ["Error: boom", "", "    at <native>", "not a frame"])
      expect(hermesStackFrame(line)).toBeUndefined();
  });

  test("the parser is ordered under the SDK's, so only a line the SDK can't read gets here", () => {
    expect(hermesStackLineParser[0]).toBeLessThan(90);
    expect(typeof hermesStackLineParser[1]).toBe("function");
  });
});

describe("the report's other annotations", () => {
  test("breadcrumbs a caller hands over are scrubbed and sent with the rest", async () => {
    const { reporter, sent } = await reporterToFakeServer();
    reporter.capture(
      new Error("boom"),
      { last_screen: "/chat/:id", last_component: "HomeWidgets", last_action: "pull" },
      false,
      {
        breadcrumbs: [
          { category: "ui.screen", data: { screen: "/chat/1" }, message: "opened for ana@example.com.br, thanks" },
          { category: "ui.action", data: { component: "ChatScreen", action: "scroll", screen: "/chat/1" } },
        ],
        componentStack: "<TabScreenContent> in <ScrollView>",
      },
    );
    expect(await reporter.flush(2000)).toBe(true);
    const body = sent[0]?.body ?? "";
    for (const value of PRIVATE) expect(body).not.toContain(value);
    const event = eventOf(body);
    expect(event.tags).toMatchObject({
      last_screen: "/chat/:id",
      last_component: "HomeWidgets",
      last_action: "pull",
    });
    // Sentry stamps a breadcrumb with the moment it arrived; everything else on it is what was handed over, scrubbed.
    const [kept, clicked] = event.breadcrumbs ?? [];
    const { timestamp, ...rest } = kept ?? {};
    expect(typeof timestamp).toBe("number");
    expect(rest).toEqual({
      category: "ui.screen",
      data: { screen: "/chat/:id" },
      message: "opened for [email], thanks",
    });
    expect(clicked).toMatchObject({
      category: "ui.action",
      data: { component: "ChatScreen", action: "scroll", screen: "/chat/:id" },
    });
    expect(event.contexts.react).toEqual({ componentStack: "<TabScreenContent> in <ScrollView>" });
  });

  test("the build's number rides as `dist`, so a source map is found by release + dist", async () => {
    const sent: string[] = [];
    const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const reporter = await createErrorReporter({
      dsn: DSN,
      environment: "production",
      release: "mobile@0.1.0",
      dist: "57",
      fetch: fake,
      platform: "javascript",
      runtime: { name: "ios" },
    });
    reporter.capture(new Error("x"));
    expect(await reporter.flush(2000)).toBe(true);
    expect(eventOf(sent[0] ?? "")).toMatchObject({ release: "mobile@0.1.0", dist: "57" });
  });

  test("a send still gets a deadline where `AbortSignal.timeout` is missing", async () => {
    const timeout = (AbortSignal as { timeout?: unknown }).timeout;
    let signal: AbortSignal | undefined;
    try {
      // Hermes on an older iOS: no `AbortSignal.timeout`. The reporter must fall back, not throw.
      (AbortSignal as { timeout?: unknown }).timeout = undefined;
      const watched = sendSignal(50);
      signal = watched.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      // And it aborts on its own deadline.
      expect(await Promise.race([aborted(signal), delay(1000).then(() => false)])).toBe(true);
      watched.done();
    } finally {
      (AbortSignal as { timeout?: unknown }).timeout = timeout;
    }
  });

  test("`AbortSignal.timeout` stays the way when it is there", () => {
    if (typeof AbortSignal.timeout !== "function") return;
    const { signal, done } = sendSignal(50);
    expect(signal).toBeInstanceOf(AbortSignal);
    done();
  });

  test("Envelope v7 UTF-8 byte length, path prefix, non-Error values and circular causes all serialize safely", async () => {
    const { reporter, sent } = await reporterToFakeServer({
      dsn: "https://pub:sec@sentry.example.invalid/sub/99",
      runtime: { name: "bun" },
    });
    reporter.capture("falha crítica com acentuação 🚀");
    const circular: Record<string, unknown> = { message: "loop" };
    circular.cause = circular;
    reporter.capture(circular);
    expect(await reporter.flush(2000)).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.url).toBe("https://sentry.example.invalid/sub/api/99/envelope/");
    expect(sent[0]?.headers["X-Sentry-Auth"]).toContain("sentry_secret=sec");
    const lines = (sent[0]?.body ?? "").split("\n");
    expect(JSON.parse(lines[1] ?? "{}").length).toBe(Buffer.byteLength(lines[2] ?? "", "utf8"));
    expect(eventOf(sent[0]?.body ?? "").exception.values[0].value).toBe("falha crítica com acentuação 🚀");
    expect(eventOf(sent[1]?.body ?? "").exception.values).toHaveLength(1);
  });

  test("deduplicates back-to-back identical errors while still sending distinct ones", async () => {
    const { reporter, sent } = await reporterToFakeServer();
    const err = new Error("same crash");
    expect(reporter.capture(err)).toBeString();
    expect(reporter.capture(err)).toBeUndefined();
    expect(reporter.capture(new Error("different crash"))).toBeString();
    expect(await reporter.flush(2000)).toBe(true);
    expect(sent).toHaveLength(2);
  });

  test("honors X-Sentry-Rate-Limits and swallows network failures without throwing", async () => {
    let calls = 0;
    const fake = (async () => {
      calls++;
      if (calls === 1) {
        return new Response("{}", { status: 429, headers: { "x-sentry-rate-limits": "60:error:project" } });
      }
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const reporter = await createErrorReporter({
      dsn: DSN,
      environment: "production",
      release: "1.0.0",
      fetch: fake,
      runtime: { name: "bun" },
    });
    expect(reporter.capture(new Error("first"))).toBeString();
    expect(await reporter.flush(2000)).toBe(true);
    // Rate-limited by the first response: dropped immediately without calling fetch again.
    expect(reporter.capture(new Error("second"))).toBeUndefined();
    expect(calls).toBe(1);

    // Network failure on a fresh reporter must never reject or throw.
    const failing = await createErrorReporter({
      dsn: DSN,
      environment: "production",
      release: "1.0.0",
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
      runtime: { name: "bun" },
    });
    expect(failing.capture(new Error("boom"))).toBeString();
    expect(await failing.flush(2000)).toBe(true);
  });

  test("flush returns false when a slow send outlasts its timeout", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reporter = await createErrorReporter({
      dsn: DSN,
      environment: "production",
      release: "1.0.0",
      fetch: (async () => {
        await gate;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      runtime: { name: "bun" },
    });
    expect(reporter.capture(new Error("slow"))).toBeString();
    expect(await reporter.flush(20)).toBe(false);
    release();
    expect(await reporter.flush(2000)).toBe(true);
  });
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const aborted = (signal: AbortSignal) =>
  new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(true), { once: true }));
