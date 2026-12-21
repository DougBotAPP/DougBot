import { afterEach, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { type ModelRequest, ProviderError } from "@dougbot/providers";
import { createFakeProvider, type FakeReply } from "@dougbot/providers/testing";
import { operator, optionsFor } from "../eval/desktop/benchmark";
import { linuxAction, linuxEnvironment, linuxSnapshot } from "../eval/desktop/linux";
import { distribution, paired, type Row, schedule, summarize } from "../eval/desktop/report";
import { directTargets, models, openLedger, providers, type Route, unavailable } from "../eval/desktop/routes";
import { failed, runTrial } from "../eval/desktop/trial";
import { tasks, type Workbench } from "../eval/desktop/workbench";
import { observeSnapshot } from "../src/screen";

let ledger: Awaited<ReturnType<typeof openLedger>> | undefined;
afterEach(async () => {
  await ledger?.close();
  ledger = undefined;
});

test("desktop benchmark requires explicit live mode and bounded, named arguments", () => {
  for (const args of [[], ["--live", "--smoke"], ["--live", "--routes", "auto"], ["--live", "--rounds", "-1"]]) {
    expect(() => optionsFor(args)).toThrow();
  }
  expect(unavailable("astra", {})).toBe("missing_openai_key");
  expect(unavailable("instant", {})).toBe("missing_inception_key");
  expect(unavailable("instant", { inception: crypto.randomUUID() })).toBeNull();
  expect(unavailable("mercury", { inception: crypto.randomUUID() })).toBe("missing_jev_key");
  expect(unavailable("throughput", {})).toBe("missing_openrouter_key");
});

test("Chrome stays the default; Linux and Astra routes must be explicit, with stdin for Astra alone", () => {
  expect(optionsFor(["--smoke"])).toMatchObject({ surface: "chrome", astraVia: "openai" });
  expect(optionsFor(["--live", "--surface", "linux", "--astra-via", "opencode"])).toMatchObject({
    surface: "linux",
    astraVia: "opencode",
  });
  expect(optionsFor(["--live", "--astra-via", "stdin", "--routes", "astra"]).astraVia).toBe("stdin");
  expect(unavailable("astra", {}, "opencode")).toBe("missing_opencode_key");
  for (const args of [
    ["--live", "--surface", "host"],
    ["--live", "--astra-via", "auto"],
    ["--live", "--astra-via", "stdin"],
    ["--smoke", "--astra-via", "stdin", "--routes", "astra"],
  ]) {
    expect(() => optionsFor(args)).toThrow();
  }
});

test("the Linux session receives only its own home, system tools and GTK settings", () => {
  const home = "/tmp/desktop-benchmark-test";
  expect(linuxEnvironment(home)).toEqual({
    HOME: home,
    TMPDIR: home,
    XDG_RUNTIME_DIR: home,
    LANG: "C.UTF-8",
    PATH: "/usr/bin:/bin",
    GDK_BACKEND: "x11",
    NO_AT_BRIDGE: "0",
  });
});

test("native actions require current refs and both GTK and the accessibility tree must confirm the receipt", () => {
  const receipt = tasks.settings.receipt;
  const field = { role: "textfield", name: "Nome de exibição", value: receipt, ref_id: "@s1:e7" };
  const tree = { role: "window", children: [field, { role: "radiobutton", name: "Semanal", ref_id: "@s1:e8" }] };
  const look = linuxSnapshot("settings", { receipt, tree });
  expect(look.verified).toBe(false);
  expect(look.observation.elements.map((element) => element.role)).toEqual(["textbox", "radio"]);
  expect(linuxAction({ kind: "fill", at: { ref: "e7" }, text: "Bia" }, look.refs)).toEqual({
    op: "act",
    command: "set-value",
    ref: "@s1:e7",
    text: "Bia",
  });
  expect(linuxAction({ kind: "click", at: { ref: "e3" } }, look.refs)).toBeNull();
  expect(linuxAction({ kind: "click", at: { x: 45, y: 30 } }, look.refs)).toBeNull();
  expect(linuxAction({ kind: "launch", app: "Terminal" }, look.refs)).toBeNull();
  expect(linuxAction({ kind: "type_secret", at: { ref: "e7" }, secret: "name" }, look.refs)).toBeNull();
  const shown = { role: "window", children: [{ role: "statictext", name: receipt }] };
  expect(linuxSnapshot("settings", { receipt, tree: shown }).verified).toBe(true);
  expect(linuxSnapshot("settings", { receipt: "Pronto", tree: shown }).verified).toBe(false);
  expect(linuxSnapshot("ticket", { receipt, tree: shown }).verified).toBe(false);
  expect(() => linuxSnapshot("settings", { receipt, tree: { ...tree, children: [field, field] } })).toThrow();
});

test("each fixture reverses order next round and never folds warmups or failures into success percentiles", () => {
  const entries = [...schedule(optionsFor(["--smoke", "--rounds", "2", "--warmup", "1"]))];
  expect(entries.filter((entry) => entry.warmup)).toHaveLength(2);
  for (const task of Object.keys(tasks)) {
    const arms = entries.filter((entry) => !entry.warmup && entry.task === task).map((entry) => entry.route);
    expect(arms.slice(0, 2).reverse()).toEqual(arms.slice(2));
  }
  const base: Row = { ...failed("timeout"), route: "astra", task: "ticket", warmup: false, round: 1, usage: [] };
  const summary = summarize([
    { ...base, warmup: true, success: true, totalMs: 1 },
    { ...base, success: true, error: null, totalMs: 11, verifiedMs: 8 },
    { ...base, totalMs: 999 },
    base,
  ]);
  expect(summary.successMs).toEqual({ n: 1, p50: 11, p95: 11, sum: 11 });
  expect(summary.firstVerifiedMs.p50).toBe(8);
  expect(summary.afterFirstVerificationMs.p50).toBe(3);
  expect(summary.attempted).toBe(2);
  expect(summary.errors).toEqual({ timeout: 2 });
  expect(distribution([]).p95).toBeNull();
  expect(distribution(Array.from({ length: 20 }, (_, index) => 20 - index)).p95).toBe(19);
});

test("task throughput counts only clean UI results, charging all active time and rejecting incomplete batches", () => {
  const base: Row = { ...failed("timeout"), route: "instant", task: "filter", warmup: false, round: 1, usage: [] };
  const success: Row = { ...base, success: true, verified: true, error: null, totalMs: 1200, verifiedMs: 900 };
  const rows: Row[] = [
    { ...success, warmup: true },
    success,
    { ...success, totalMs: 1000, verifiedMs: 750 },
    { ...success, events: [{ kind: "action", name: "click", ms: 12, afterVerification: true }] },
    { ...base, totalMs: 1600 },
  ];
  expect(summarize(rows).taskThroughput).toEqual({
    activeMs: 5000,
    cleanVerified: 2,
    cleanVerifiedPerMinute: 24,
    verifiedWithinOneSecond: 2,
    finishedWithinOneSecond: 1,
    fractionAfterVerification: 0.25,
  });
  expect(summarize([...rows, base]).taskThroughput.cleanVerifiedPerMinute).toBeNull();
  expect(summarize([]).taskThroughput.cleanVerifiedPerMinute).toBeNull();
  expect(summarize([{ ...base, totalMs: 2000 }]).taskThroughput.cleanVerifiedPerMinute).toBe(0);
});

test("planner throughput weights reported tokens by full call time and skips unmeasured calls", () => {
  const row: Row = {
    ...failed("timeout"),
    route: "instant",
    task: "filter",
    warmup: false,
    round: 1,
    usage: [],
    events: [
      { kind: "planner", name: "model", ms: 100, firstTextMs: 50, reportedOutputTokens: 10 },
      { kind: "planner", name: "model", ms: 400, firstTextMs: 320, reportedOutputTokens: 20 },
      { kind: "planner", name: "model", ms: 200, firstTextMs: 150 },
      { kind: "planner", name: "model", ms: 500, firstTextMs: 10, reportedOutputTokens: 90, error: "timeout" },
      { kind: "action", name: "click", ms: 150 },
    ],
  };
  const result = summarize([row, { ...row, warmup: true }]);
  expect(result.plannerFirstTextMs).toEqual({ n: 3, p50: 150, p95: 320, sum: 520 });
  expect(result.plannerThroughput).toEqual({ calls: 2, outputTokens: 30, plannerMs: 500, outputTokensPerSecond: 60 });
  expect(summarize([]).plannerThroughput.outputTokensPerSecond).toBeNull();
});

test("paired deltas match task and round, skip warmups, and count one-sided failures separately", () => {
  const base: Row = { ...failed("timeout"), route: "instant", task: "filter", warmup: false, round: 1, usage: [] };
  const success: Row = { ...base, success: true, verified: true, error: null, totalMs: 120, verifiedMs: 80 };
  const rows: Row[] = [
    { ...success, warmup: true },
    success,
    { ...success, route: "mercury", task: "ticket" },
    { ...success, route: "mercury", round: 2 },
    { ...success, route: "mercury", totalMs: 110, verifiedMs: 90 },
    { ...base, round: 2 },
    { ...success, round: 3 },
    { ...base, route: "mercury", round: 3 },
  ];
  expect(paired(rows, "instant", "mercury")).toMatchObject({
    matched: 3,
    unmatched: 1,
    bothSucceeded: 1,
    onlyCandidate: 1,
    onlyBaseline: 1,
    bothFailed: 0,
    firstVerifiedDeltaMs: { n: 1, p50: 10, slower: 1 },
    totalDeltaMs: { n: 1, p50: -10, faster: 1 },
  });
});

function fixture(): Workbench {
  let correct = false;
  const page = () => observeSnapshot({ text: `- button "Urgentes" [ref=e2]\n- status: ${correct ? "OK" : "Todos"}` });
  return {
    version: "fake",
    observe: async () => page(),
    perform: async (action) => {
      correct = action.kind === "click" && "ref" in action.at && action.at.ref === "e2";
      return { ok: true, observation: page() };
    },
    verified: () => correct,
    close: async () => {},
  };
}

const marker = "this-text-must-never-be-logged";
const done = { chunks: [JSON.stringify({ done: marker })] };
const click = { chunks: ['{"steps":[{"do":"click","target":"e2","expect":"OK"}]}'] };

const request: ModelRequest = {
  model: models.astra,
  messages: [{ role: "user", content: "Fixture" }],
  system: "Test",
  effort: "low",
  maxTokens: 256,
};
const streamOptions = { apiKey: marker, onDelta: () => {} };

test("stdin passes only the prompt to the operator and a single unpriced answer to the navigator", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let prompt = "";
  output.on("data", (chunk) => {
    prompt += chunk.toString();
  });
  const external = operator(input, output);
  try {
    const response = external.adapter.stream(request, streamOptions);
    input.write('{"done":"OK"}\n');
    const result = await response;
    expect(result.model).toBe(models.astra);
    expect(result.text).toBe('{"done":"OK"}');
    expect(result.usage.inputTokens + result.usage.outputTokens).toBe(0);
    expect(prompt).toBe("Test\nFixture\nNext JSON: ");
    await expect(external.adapter.stream({ ...request, model: models.mercury }, streamOptions)).rejects.toThrow(
      "wrong_model",
    );
  } finally {
    external.close();
  }
});

test("Astra pins the chosen Responses endpoint, rejects redirects, and never retries on a second provider", async () => {
  for (const [via, endpoint] of [
    ["openai", "https://api.openai.com/v1/responses"],
    ["opencode", "https://opencode.ai/inference/v1/responses"],
  ] as const) {
    const calls: object[] = [];
    const { openai } = providers(
      (async (url, init) => {
        calls.push({ endpoint: String(url), model: JSON.parse(String(init?.body)).model, redirect: init?.redirect });
        return Response.json({ error: { message: marker } }, { status: 429 });
      }) as typeof fetch,
      via,
    );
    if (!openai) throw new Error("missing adapter");
    await expect(openai.stream(request, streamOptions)).rejects.toBeInstanceOf(ProviderError);
    expect(calls).toEqual([{ endpoint, model: models.astra, redirect: "error" }]);
  }
});

async function setup(replies: (FakeReply | Error)[], budget = 1e9) {
  const signals: ModelRequest["signal"][] = [];
  const fake = createFakeProvider((request) => {
    signals.push(request.signal);
    return replies.shift() ?? new Error(marker);
  });
  const keys = { openai: marker, inception: marker, jev: marker };
  const database = await openLedger(keys, { openai: fake, inception: fake }, budget);
  ledger = database;
  async function attempt(route: Route, timeoutMs = 3000, status = 200) {
    const context = await database.context(route, tasks.filter.prompt);
    const result = await runTrial({
      route,
      task: "filter",
      context,
      gateway: database.gateway,
      ui: fixture(),
      jevKey: directTargets(route) ? undefined : keys.jev,
      http: (async () =>
        Response.json(
          { answers: { holds: { noul: 1 } }, usage: { input_tokens: 100 }, marker },
          { status },
        )) as unknown as typeof fetch,
      maxCalls: 3,
      timeoutMs,
    });
    const usage = await database.finish(context.runId, result.success);
    expect(JSON.stringify({ result, usage })).not.toContain(marker);
    return { result, usage };
  }
  return { attempt, fake, signals };
}

test("Mercury instant and Astra receive identical direct tasks without a judge and use distinct providers", async () => {
  const direct = { chunks: ['{"steps":[{"do":"click","target":"e2"}]}'] };
  const { attempt, fake } = await setup([direct, done, direct, done]);
  for (const route of ["astra", "instant"] as const) {
    const { result, usage } = await attempt(route);
    expect(result.success).toBe(true);
    expect(result.events.map((event) => event.kind)).toEqual(["observe", "planner", "action", "planner"]);
    expect(usage.some((record) => record.kind === "router")).toBe(false);
  }
  expect(fake.calls[0]?.request.model).toBe(models.astra);
  expect(fake.calls[2]?.request.model).toBe(models.mercury);
  expect(fake.calls[2]?.request.effort).toBe("none");
  expect(fake.calls[2]?.request.system).toEqual(fake.calls[0]?.request.system);
  expect(fake.calls[2]?.request.messages).toEqual(fake.calls[0]?.request.messages);
});

test("the task stays free of harness instructions and a second click after success is counted", async () => {
  const action = { chunks: ['{"steps":[{"do":"click","target":"e2"}]}'] };
  const { attempt, fake } = await setup([action, action, done]);
  const { result, usage } = await attempt("instant");
  expect(JSON.stringify(fake.calls[0]?.request.system)).toContain("No judge is available");
  expect(JSON.stringify(fake.calls[0]?.request.messages)).not.toContain("No judge is available");
  expect(result.events.filter((event) => event.afterVerification).map((event) => event.name)).toEqual(["click"]);
  const row: Row = { task: "filter", route: "instant", round: 1, warmup: false, ...result, usage };
  expect(summarize([row, { ...row, warmup: true }])).toMatchObject({
    successes: 1,
    successesWithoutExtraActions: 0,
    extraActions: 1,
    cleanSuccessMs: { n: 0 },
  });
});

test("only UI evidence passes, with a real gateway, separate Jev accounting, and no model substitution", async () => {
  const { attempt, fake } = await setup([done, click, done, { ...done, model: "wrong-model" }]);
  const unearned = await attempt("astra");
  expect(unearned.result.error).toBe("ui_mismatch");
  expect(unearned.result.verifiedMs).toBeNull();
  expect(fake.calls[0]?.request.effort).toBe("low");
  const actual = await attempt("mercury");
  expect(actual.result.success).toBe(true);
  expect(actual.result.events.map((event) => event.kind)).toEqual(["observe", "planner", "action", "jev", "planner"]);
  expect(actual.usage.find((record) => record.kind === "router")?.costNanoUsd).toBe(4200);
  expect(fake.calls[1]?.request.effort).toBe("none");
  expect(fake.calls[1]?.request.model).toBe(models.mercury);
  expect((await attempt("astra")).result.error).toBe("unexpected_model");
  expect(fake.calls).toHaveLength(4);
});

test("failed planner and Jev calls stay failed even when the UI changed, and timeouts abort the provider", async () => {
  const { attempt, fake } = await setup([
    new ProviderError(marker, false, 403),
    click,
    { ...done, before: new Promise(() => {}) },
  ]);
  expect((await attempt("astra")).result.error).toBe("http_403");
  const noJudge = await attempt("mercury", 3000, 429);
  expect(noJudge.result.verified).toBe(true);
  expect(noJudge.result.error).toBe("jev_limited");
  const timeout = await attempt("astra", 150);
  expect(timeout.result.error).toBe("timeout");
  expect(timeout.result.events.at(-1)?.error).toBe("timeout");
  expect(fake.calls).toHaveLength(3);
});

test("a silent Mercury call is cancelled once without replaying the previous click", async () => {
  const pending = { ...done, before: new Promise<void>(() => {}) };
  const { attempt, fake, signals } = await setup([click, pending, done, pending]);
  const recovered = await attempt("instant", 5000);
  expect(recovered.result.success).toBe(true);
  expect(recovered.result.events.map((event) => event.error ?? event.kind)).toEqual([
    "observe",
    "planner",
    "action",
    "first_output_timeout",
    "planner",
  ]);
  expect(signals[1]?.aborted).toBe(true);
  expect(signals[2]?.aborted).toBe(false);
  expect(fake.calls[2]?.request.messages).toEqual(fake.calls[1]?.request.messages);
  const baseline = await attempt("patient", 1650);
  expect(baseline.result.error).toBe("timeout");
  expect(fake.calls).toHaveLength(4);
});

test("gateway refuses a planner above its local budget before sending anything", async () => {
  const { attempt, fake } = await setup([done], 1);
  expect((await attempt("astra")).result.error).toBe("budget");
  expect(fake.calls).toHaveLength(0);
});

test("the live adapters send instant to Inception and pin throughput on OpenRouter without retrying refusals", async () => {
  const bodies: Record<string, unknown>[] = [];
  const adapters = providers((async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ error: { message: marker } }, { status: 429 });
  }) as typeof fetch);
  for (const [provider, model] of [
    ["inception", models.mercury],
    ["openrouter", models.throughput],
  ] as const) {
    const adapter = adapters[provider];
    if (!adapter) throw new Error("missing adapter");
    await expect(
      adapter.stream(
        { model, system: "Test", messages: [{ role: "user", content: "Test" }], effort: "none", maxTokens: 256 },
        { apiKey: marker, onDelta: () => {} },
      ),
    ).rejects.toBeInstanceOf(ProviderError);
  }
  expect(bodies).toHaveLength(2);
  expect(bodies[0]?.reasoning_effort).toBe("instant");
  expect(bodies[1]?.provider).toEqual({ sort: "throughput", allow_fallbacks: false, require_parameters: true });
  expect(bodies[1]?.reasoning).toEqual({ enabled: false });
});
