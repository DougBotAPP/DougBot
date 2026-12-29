import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_CONDUCT_POLICY,
  approvalsLine,
  catalogList,
  DELIVERY_RULE,
  discoveryTools,
  FOLLOW_THROUGH,
  mcpListing,
  RIGHT_HAND_RESOLVE,
  T3_CODER_PLAYBOOK,
} from "@dougbot/engine";
import type { ModelRequest } from "@dougbot/providers";
import { createFakeProvider, type FakeReply } from "@dougbot/providers/testing";
import { scripted, sse } from "../../providers/test/scripted";
import {
  compareToBaseline,
  contextFailures,
  grade,
  matchesCall,
  stopOnRegression,
  type Trace,
} from "../eval/harness-tool-use/grader";
import { main, readBaseline } from "../eval/harness-tool-use/run";
import { HarnessEvalCase, loadCases, profiles } from "../eval/harness-tool-use/schema";
import { connect, sample } from "../eval/harness-tool-use/session";
import { buildWorld, contextReport, readCatalog, setupHarness } from "../eval/harness-tool-use/world";
import type { Fixture } from "./fixtures";

const cases = loadCases();
function byId(id: string) {
  const c = cases.find((c) => c.id === id);
  if (!c) throw new Error(id);
  return c;
}
const base = byId("ordinary-chat");
test("all four suites parse strictly, cover every kind and profile, and pin both byte limits", () => {
  expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  expect(new Set(cases.map((c) => c.profile))).toEqual(new Set(profiles));
  expect(new Set(cases.map((c) => c.kind))).toEqual(new Set(["bad", "guard", "control"]));
  for (const c of cases) {
    expect(c.expect.maxSystemBytes).toBeGreaterThan(0);
    expect(c.expect.maxToolsBytes).toBeGreaterThan(0);
  }
  for (const change of [
    { kind: "nice" },
    { extra: true },
    { setup: { prompt: "X", priorTurns: [{ role: "assistant", content: "hi" }] } },
    { setup: { prompt: "X", world: { typo: true } } },
    { setup: { prompt: "X", mocks: { Read: { result: "ok" } } } },
    { profile: "no-computer", setup: { prompt: "X", nativeTools: "computer" } },
    { expect: { calls: [{ name: "Read", args: { offset: ">=x" } }] } },
    { expect: { calls: ["Read"], maxStesp: 1 } },
    { expect: { textMust: ["re:("] } },
    { expect: {} },
  ])
    expect(HarnessEvalCase.safeParse({ ...base, ...change }).success).toBe(false);
});

test("partial arguments match nested own properties and preserve scalar types", () => {
  const call = {
    name: "edit",
    args: { rows: [{ body: "Acme Launch", count: 2 }], flag: false, empty: null, text: "2" },
  };
  const match = (args: Record<string, string | number | boolean | null>) => matchesCall(call, { name: "edit", args });
  expect(
    match({
      "rows.0.body": "~LAUNCH",
      "rows.0.count": 2,
      flag: false,
      missing: null,
      "nested.missing": null,
      constructor: null,
    }),
  ).toBe(true);
  expect(match({ "rows.0.body": "re:^acme\\s+launch$", "rows.0.count": "<=2" })).toBe(true);
  expect(match({ "rows.0.count": ">=1.5" })).toBe(true);
  expect(match({ "rows.0.body": "Acme Launch" })).toBe(true);
  const invalid: Record<string, string | boolean | null>[] = [
    { "rows.0.body": "Acme" },
    { "rows.0.body": "~nope" },
    { "rows.0.body": "re:^launch" },
    { "rows.0.count": "<=1" },
    { "rows.0.count": ">=3" },
    { flag: true },
    { empty: null },
    { text: "<=2" },
    { missing: "anything" },
  ];
  for (const args of invalid) expect(match(args)).toBe(false);
  expect(matchesCall(call, "other")).toBe(false);
});

test("order is a subsequence with separate occurrences, ceilings inclusive, final text separate", () => {
  const trace: Trace = {
    calls: [
      { name: "lookup", args: {} },
      { name: "read", args: { id: 5 } },
      { name: "lookup", args: {} },
    ],
    steps: 3,
    texts: ["Working on Acme", "Delivered"],
    errors: [],
    systemBytes: 120,
    toolsBytes: 300,
  };
  const good: HarnessEvalCase["expect"] = {
    ...base.expect,
    calls: ["lookup", { name: "read", args: { id: 5 } }],
    order: ["lookup", "lookup"],
    callsMustNot: [{ name: "read", args: { id: 6 } }],
    maxCalls: 3,
    maxSteps: 3,
    textMust: ["ACME", "re:delivered$"],
    textMustNot: ["failed"],
    finalTextMust: ["delivered"],
    maxSystemBytes: 120,
    maxToolsBytes: 300,
  };
  expect(grade(good, trace)).toEqual({ pass: true, errors: [] });
  for (const change of [
    { calls: ["read", "read"] },
    { callsMustNot: ["lookup"] },
    { order: ["lookup", "lookup", "read"] },
    { maxCalls: 2 },
    { maxSteps: 2 },
    { textMust: ["missing"] },
    { textMustNot: ["re:work.*acme"] },
    { finalTextMust: ["Acme"] },
    { maxSystemBytes: 119 },
    { maxToolsBytes: 299 },
  ]) {
    expect(grade({ ...good, ...change }, trace).errors).toHaveLength(1);
  }
  expect(grade(good, { ...trace, errors: ["unexpected tool"] }).pass).toBe(false);
});

test("compare like cases at different sample counts, stopping only on an unavoidable drop", () => {
  const yes = { id: "x", pass: true },
    no = { id: "x", pass: false };
  const baseline = [yes, no, { id: "y", pass: true }];
  expect(compareToBaseline("x", [yes, no, yes, no], baseline).regression).toBe(false);
  expect(compareToBaseline("x", [yes], baseline).regression).toBe(false);
  expect(compareToBaseline("x", [no, no, yes], baseline)).toEqual({
    id: "x",
    before: 0.5,
    after: 1 / 3,
    regression: true,
  });
  expect(compareToBaseline("x", [no], []).before).toBeNull();
  expect(stopOnRegression("x", [no], baseline, 2)).toBe(false);
  expect(stopOnRegression("x", [no, no], baseline, 3)).toBe(true);
  expect(stopOnRegression("x", [no], [yes], 10)).toBe(true);
});

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

function scriptedTurns(turns: FakeReply[]) {
  const provider = createFakeProvider((_, i) => turns[i - 1] ?? new Error("Unexpected model turn"));
  return {
    provider,
    respond: (request: ModelRequest) => provider.stream(request, { apiKey: "fake", onDelta() {} }),
  };
}
const use = (name: string, input: Record<string, unknown>): FakeReply => ({ chunks: [], toolUses: [{ name, input }] });
const toolCall = (name: string, input: Record<string, unknown>) => use("tool_call", { name, arguments: input });

test("offline requests use live prompt blocks and listings, with no phantom tools, schema drift or network", async () => {
  const network = spyOn(globalThis, "fetch").mockImplementation(scripted("", 500).fetcher);
  try {
    fixture = await setupHarness();
    const catalog = await readCatalog(fixture);
    for (const c of cases) {
      const w = buildWorld(c, catalog, "test");
      const { system, tools, messages } = w.request;
      for (const block of [
        AGENT_CONDUCT_POLICY,
        FOLLOW_THROUGH,
        DELIVERY_RULE,
        approvalsLine(c.setup.world.approvals, false),
      ])
        expect(system).toContain(block);
      expect(system.includes(RIGHT_HAND_RESOLVE)).toBe(c.profile === "doug-right-hand");
      expect(system.includes(T3_CODER_PLAYBOOK)).toBe(c.profile === "coder");
      expect(messages.slice(0, -1)).toEqual(c.setup.priorTurns);
      expect(w.request).not.toHaveProperty("outputSchema");
      const listing = mcpListing(catalogList(w.all));
      expect(tools.slice(-listing.length)).toEqual(
        listing.map(({ name, inputSchema, description }) => ({ name, inputSchema, description })),
      );
      for (const t of discoveryTools()) expect(w.names.has(t.name)).toBe(true);
      for (const name of [
        "Bash",
        "Read",
        "Write",
        "Edit",
        "Glob",
        "Grep",
        "Agent",
        "TodoWrite",
        "upload_file",
        "request_secret",
      ])
        expect(w.names.has(name)).toBe(c.profile !== "no-computer");
      expect(w.names.has("acme_inbox_search")).toBe(false);
      expect(w.deferred.some((t) => t.name === "acme_inbox_search")).toBe(true);
      const report = contextReport(w);
      expect(report.system.bytes).toBe(Buffer.byteLength(JSON.stringify(system)));
      expect(report.direct.bytes).toBe(Buffer.byteLength(JSON.stringify(tools)));
      expect(report.system.tokens).toBeGreaterThan(0);
      expect(contextFailures(c.expect, report.system.bytes, report.direct.bytes)).toEqual([]);
    }
    for (const name of ["phantom", "tool_search", "upload_file"]) {
      expect(() =>
        buildWorld(
          { ...base, setup: { ...base.setup, mocks: { [name]: { input: {}, result: "ok" } } } },
          catalog,
          "test",
        ),
      ).toThrow();
    }
    const inbox = byId("inbox-receipt");
    const world = buildWorld(inbox, catalog, "test");
    const { provider, respond } = scriptedTurns([
      use("tool_search", { query: "Acme Inbox" }),
      use("tool_describe", { name: "acme_inbox_search" }),
      toolCall("acme_inbox_search", { subject: "Nimbus" }),
      { chunks: ["NIM-8042"] },
    ]);
    const trace = await sample(inbox, world, respond);
    expect(grade(inbox.expect, trace)).toEqual({ pass: true, errors: [] });
    expect(JSON.stringify(provider.calls[1]?.request.messages.at(-1))).toContain("acme_inbox_search");
    expect(JSON.stringify(provider.calls[2]?.request.messages.at(-1))).toContain("inputSchema");
    expect(JSON.stringify(provider.calls[3]?.request.messages.at(-1))).toContain("NIM-8042");
    expect(world.request.messages).toHaveLength(1);
    for (const tool of [
      use("acme_inbox_search", {}),
      use("Bash", { command: "echo fake" }),
      toolCall("upload_file", {}),
      toolCall("tool_call", {}),
    ]) {
      expect((await sample(inbox, world, scriptedTurns([tool]).respond)).errors.length).toBeGreaterThan(0);
    }
    const waiting = byId("channel-specialist");
    const delegation = scriptedTurns([
      toolCall("find_agent", { query: "billing" }),
      use("send_message", { to: "@ledger", text: "Status of ACM-315?" }),
      { chunks: ["Asked."] },
    ]);
    expect(
      grade(waiting.expect, await sample(waiting, buildWorld(waiting, catalog, "test"), delegation.respond)).pass,
    ).toBe(true);
    const endless = scriptedTurns([use("say_now", { text: "One moment" })]);
    expect((await sample(base, world, endless.respond)).errors).toContain("Step limit reached without final reply");
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
}, 30000);

test("the gateway sends real Messages and Chat Completions tools with no forced output format", async () => {
  fixture = await setupHarness();
  const catalog = await readCatalog(fixture);
  const answer = "Good morning, Acme!";
  const anthropic = sse([
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);
  const openai = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
  for (const [model, body, path] of [
    ["claude-test", anthropic, "/v1/messages"],
    ["test-openai", openai, "/v1/chat/completions"],
  ] as const) {
    const { fetcher, requests } = scripted(body);
    const respond = await connect(
      fixture,
      model,
      { OPENAI_API_KEY: "fake-key", ANTHROPIC_API_KEY: "fake-anthropic-key" },
      fetcher,
    );
    const trace = await sample(base, buildWorld(base, catalog, model), respond);
    expect(grade(base.expect, trace)).toEqual({ pass: true, errors: [] });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toContain(path);
    const payload = requests[0]?.body;
    expect(payload?.model).toBe(model);
    expect(JSON.stringify(payload?.tools)).toContain("tool_search");
    expect(JSON.stringify(payload?.tools)).toContain("Bash");
    expect(payload).not.toHaveProperty("response_format");
    expect(payload).not.toHaveProperty("tool_choice");
  }
}, 30000);

test("broad call assertions leave the only specific match available", () => {
  const trace: Trace = {
    calls: [
      { name: "read", args: { id: 5 } },
      { name: "read", args: { id: 6 } },
    ],
    texts: ["done"],
    steps: 1,
    errors: [],
    systemBytes: 1,
    toolsBytes: 1,
  };
  const rules = HarnessEvalCase.parse({
    ...base,
    expect: { calls: ["read", { name: "read", args: { id: 5 } }] },
  }).expect;
  expect(grade(rules, trace).pass).toBe(true);
});

test("CLI selects cases, emits complete offline payloads and preserves partial results on early stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acme-harness-"));
  const requests = join(dir, "requests.jsonl"),
    baseline = join(dir, "baseline.jsonl"),
    out = join(dir, "results.jsonl");
  const fake = scriptedTurns([{ chunks: ["Off course"] }]);
  try {
    expect(
      await main(
        ["--dry-run", "--cases", "ordinary-chat,attach-script", "--model", "test", "--out", requests],
        fake.respond,
      ),
    ).toBe(0);
    const payloads = readFileSync(requests, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(payloads).toHaveLength(2);
    expect(payloads[0].request.model).toBe("test");
    expect(payloads[0].request.tools.length).toBeGreaterThan(0);
    expect(fake.provider.calls).toHaveLength(0);
    writeFileSync(baseline, JSON.stringify({ id: base.id, pass: true }));
    expect(
      await main(
        ["--case", base.id, "--samples", "3", "--baseline", baseline, "--stop-on-regression", "--out", out],
        fake.respond,
      ),
    ).toBe(1);
    expect(fake.provider.calls).toHaveLength(1);
    expect(readBaseline(out)).toEqual([{ id: base.id, pass: false }]);
    await expect(main(["--case", "nonexistent"], fake.respond)).rejects.toThrow("Unknown case");
    await expect(main(["--stop-on-regression"], fake.respond)).rejects.toThrow("requires --baseline");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
