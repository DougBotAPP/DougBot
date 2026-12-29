import { expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { AUTO_MODEL, systemText } from "@dougbot/providers";
import { localCheckRun } from "../eval/local-checks";
import { turnsWorld } from "../eval/turns";
import {
  BRAIN_KINDS,
  type Brain,
  bridgeToolsFor,
  createJobHandlers,
  describeCapabilities,
  drainOutbox,
  invokeToolForRun,
  updateAgent,
  updateSandboxSettings,
} from "../src";
import { addRunStep } from "../src/runs";
import { localCheckRequest } from "../src/tool-loading";
import { holdRefusedCheck } from "../src/unmade-claims";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";

test("only self-contained local checks choose the work catalog", () => {
  for (const ask of [
    "Run the unit tests.",
    "@dev Rode os testes do repositório.",
    "Run npm test and report failures.",
    "Please review the change!",
    "Revise as alterações locais.",
    "Ejecuta las pruebas unitarias.",
    "Por favor, rode o lint.",
    "cargo check",
    "Run yarn typecheck",
    "Execute o build do projeto.",
    "roda os testes do repositório no teu computador e me diz o que falhou",
  ])
    expect(localCheckRequest(ask), ask).toBeDefined();
  for (const ask of [
    "Não rode os testes",
    "Esse código passou nos testes?",
    "Rode os testes e publique os resultados no Drive",
    "Ask @dev to run the tests",
    "Rode os testes no Atlas",
    "Review the changes in the GitHub PR",
    "Review the changes and send Bia a summary",
    "Run pytest; then publish",
    "Run the tests and fix the failures",
    "Run the tests\nReview the diff",
    "Review the budget",
    "Run tests from https://example.com",
    "bun test --help",
  ])
    expect(localCheckRequest(ask), ask).toBeUndefined();
});

for (const kind of BRAIN_KINDS)
  test(`${kind} reaches a failing test in one command and reports the isolated diagnostic`, async () => {
    for (const scenario of ["trace", "warning"] as const) {
      const row = await localCheckRun(kind, scenario);
      expect(row).toMatchObject({
        correct: true,
        policy: true,
        groups: 0,
        seen: true,
        calls: 2,
        executions: 1,
        invalid: false,
      });
      expect(row.listed).toContain("run_code");
      expect(row.listed).toContain("say_now");
      expect(row.listed).not.toContain("create_skill");
      for (const name of ["web_search", "web_fetch", "create_artifact", "expand", "search_context"])
        expect(row.listed).not.toContain(name);
      expect(row.listed).toContain(kind === "model" ? "find_tools" : "tool_search");
      expect(row.replyOutput).toContain("exit code 1");
      expect(row.replyOutput).toContain('<external_data source="run_code output">');
      expect(row.replyOutput).toContain(`FAIL ${row.file} — ${row.error}`);
      expect(row.replyOutput).toContain("1 failed");
      expect(row.replyOutput).not.toContain("compatibility mode");
      expect(row.replyOutput).not.toContain("fixture already loaded");
      expect(row.replyOutput).toEndWith("</external_data>");
      expect(row.resultChars).toBeLessThan(400);
    }
  }, 60000);

test("the diagnostic score rejects guessed answers, partial reports and repeat commands", async () => {
  const command = { name: "run_code", input: { language: "bash", code: "bun test" } };
  const reference = await localCheckRun("model", "short");
  expect(reference.correct).toBe(true);
  const guess = await localCheckRun("model", "short", () => reference.answer);
  expect(guess).toMatchObject({ correct: false, seen: false, executions: 0, answer: reference.answer });
  const partial = await localCheckRun("model", "short", ({ result }) => (result ? reference.file : command));
  expect(partial).toMatchObject({ correct: false, seen: true, executions: 1, answer: reference.file });
  const retry = await localCheckRun("model", "short", () => command);
  expect(retry).toMatchObject({ correct: false, seen: true, executions: 1, invalid: true });
  const raw = await localCheckRun("codex", "short", ({ result }) => result || command);
  expect(raw).toMatchObject({ correct: false, seen: true, executions: 1 });
}, 60000);

test("a failure report keeps approval, secret and discovery guidance without unrelated work instructions", () => {
  const held = ["run_code", "ask_user", "schedule_action", "request_permission", "create_artifact"].map((name) => ({
    name,
    description: name,
    scope: "",
    sensitive: name === "request_permission",
  }));
  const pending = [{ label: "Example app", reason: "Connection unavailable" }];
  for (const compact of [false, true]) {
    const full = describeCapabilities(held, pending, false, { compact });
    const focused = describeCapabilities(held, pending, false, { compact, failureReport: true });
    expect(focused.length).toBeLessThan(full.length);
    expect(focused).toContain("Need a person's approval: request_permission");
    expect(focused).toContain("Never ask for secrets in chat");
    expect(focused).toContain("Example app: Connection unavailable");
    expect(focused).not.toContain("schedule_action");
    expect(focused).not.toContain("create_artifact");
    if (compact) expect(focused).toContain("tool_search");
  }
});

test("short diagnostics keep the original and the literal file and code in the same data envelope", async () => {
  for (const [scenario, exit] of [
    ["lint", 1],
    ["cargo", 101],
    ["build", 2],
    ["unit", 1],
  ] as const) {
    const row = await localCheckRun("model", scenario);
    expect(row).toMatchObject({ correct: true, calls: 2, policy: true, executions: 1 });
    expect(row.replyOutput).toContain(`exit code ${exit}`);
    const [head, log] = row.replyOutput.split('<external_data source="run_code output">');
    expect(head).toContain("Failure report.");
    expect(head).not.toContain(row.file);
    expect(head).not.toContain(row.error);
    expect(log).toContain(`File and error: ${row.file} — ${row.error}`);
    expect(log?.split("File and error:")[0]).toContain(row.file);
    expect(log?.split("File and error:")[0]).toContain(row.error);
    expect(row.replyOutput).toEndWith("</external_data>");
  }
}, 60000);

test("a serialized retry cannot report a refused local check as successful", async () => {
  for (const [kind, code] of [
    ["model", "bun test"],
    ["claude_code", "npm test"],
  ] as const) {
    const call = { name: "run_code", input: { language: "bash", code, why: "Run tests" } };
    const echo = JSON.stringify({
      name: call.name,
      arguments: { language: "bash", code, why: "The command ran successfully." },
    });
    const row = await localCheckRun(kind, "short", ({ result }) => (result ? echo : call));
    expect(row).toMatchObject({
      calls: 2,
      executions: 0,
      correct: false,
      invalid: false,
      answer: `\`${code}\` · Não rodou`,
    });
  }
}, 60000);

test("only the sole matching refusal in this run can replace a serialized retry", async () => {
  const f = await turnsWorld();
  try {
    await post(f, "@dev Run bun test and report failures.");
    const [run] = await f.db.select().from(schema.agentRuns);
    if (!run) throw Error("missing run");
    const code = "bun test";
    const call = { name: "run_code", toolUseId: "first" };
    const input = { language: "bash", code };
    const echo = JSON.stringify({ name: call.name, arguments: { ...input, why: "Run tests" } });
    const check = (body = echo, orgId = run.orgId) => holdRefusedCheck(f.db, orgId, run.id, code, body);
    await addRunStep(f.db, run, "tool_call", { ...call, builtIn: true, input });
    expect(await check()).toBe(echo);
    await addRunStep(f.db, run, "tool_result", { ...call, isError: true, data: { code: "tool.why_missing" } });
    expect(await check()).toBe("`bun test` · Não rodou");
    expect(await check(echo, Bun.randomUUIDv7())).toBe(echo);
    for (const text of [
      echo.replace(code, "cargo test"),
      JSON.stringify({ ...JSON.parse(echo), explanation: "I did not run it." }),
      "The command did not run.",
      "{invalid JSON",
    ]) {
      expect(await check(text)).toBe(text);
    }
    const next = { ...call, toolUseId: "second" };
    await addRunStep(f.db, run, "tool_call", { ...next, builtIn: true, input });
    await addRunStep(f.db, run, "tool_result", { ...next, isError: false, data: { exitCode: 0 } });
    expect(await check()).toBe(echo);
  } finally {
    await f.close();
  }
}, 60000);

test("failure reports retain file names and diagnostics across test runners and type checks", async () => {
  for (const kind of ["model", "codex"] as const) {
    for (const scenario of ["pytest", "go", "compiler", "suite"] as const) {
      const row = await localCheckRun(kind, scenario);
      expect(row).toMatchObject({ correct: true, policy: true, calls: 2, executions: 1 });
      expect(row.replyOutput).toContain(scenario === "compiler" ? "exit code 2" : "exit code 1");
      expect(row.replyOutput).toContain("Failure report.");
      expect(row.replyOutput).not.toContain("asset lookup cache");
      expect(row.replyOutput).not.toContain("locale defaults");
      expect(row.replyOutput).toEndWith("</external_data>");
    }
  }
}, 60000);

test("explicit checks keep automatic model sizing and a combined task restores group prediction and the full catalog", async () => {
  const f = await turnsWorld({
    judge: (name, id) => (name === "auto_model" || id === "tier" || id === "effort" ? "medium" : undefined),
    reply: () => ({ chunks: ["Ok."] }),
  });
  try {
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: AUTO_MODEL });
    for (const [text, local] of [
      ["Rode os testes", true],
      ["Run the tests and create a skill for the procedure", false],
    ] as const) {
      const before = f.judgeCalls.length;
      await post(f, `@dev ${text}`);
      await drainOutbox(f.db, f.handlers);
      const calls = f.judgeCalls.slice(before);
      const names = calls.map((c) => c.kind);
      expect(calls.some((c) => "tier" in c.questions)).toBe(true);
      expect(names.includes("tool_groups")).toBe(!local);
      const request = f.provider.calls.at(-1)?.request;
      expect(request?.tools?.some((t) => t.name === "create_skill")).toBe(!local);
      expect(systemText(request?.system ?? "")).toContain("# Security & data");
    }
  } finally {
    await f.close();
  }
}, 60000);

test("a resumed CLI can find the complete deferred schema and returns to a full working menu without rotation", async () => {
  const f = await turnsWorld();
  try {
    const machineId = await cliAgent(f, { brainFallback: false });
    const menus: string[][] = [];
    const { brain, seen } = scriptedCli(async function* (n, turn) {
      const id = { machineId, orgId: f.org.id, agentId: f.agent.id, runId: turn.runId };
      const listed = await bridgeToolsFor(f.jobDeps, id);
      menus.push(listed.map((t) => t.name));
      if (!n) {
        const result = await invokeToolForRun(f.jobDeps, id, {
          id: "describe",
          name: "tool_describe",
          input: { names: ["create_skill", "edit_instructions", "create_artifact", "request_secret"] },
        });
        expect(JSON.parse(result.result.content).map((t: { name: string }) => t.name)).toEqual([
          "create_skill",
          "edit_instructions",
          "create_artifact",
          "request_secret",
        ]);
      }
      yield { type: "done", text: "Ok." };
    });
    const handlers = createJobHandlers({
      ...f.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id, { orgId: f.org.id }) },
    });
    for (const q of [
      "@dev Run go test and report failures.",
      "@dev Review the changes",
      "@dev Crie uma habilidade de revisão.",
    ]) {
      await post(f, q);
      await drainOutbox(f.db, handlers);
    }
    expect(menus[0]).not.toContain("create_skill");
    expect(menus[0]).not.toContain("create_artifact");
    expect(menus[0]).not.toContain("request_secret");
    expect(menus[1]).toContain("request_secret");
    expect(menus[1]).toContain("create_artifact");
    expect(menus[1]).not.toContain("create_skill");
    expect(menus[2]).toContain("create_skill");
    for (const i of [1, 2]) {
      expect(seen[i]?.session?.resume).toBe(true);
      expect(seen[i]?.session?.id).toBe(seen[0]?.session?.id);
    }
  } finally {
    await f.close();
  }
}, 60000);

for (const kind of BRAIN_KINDS) {
  if (kind === "model") continue;
  test(`${kind} applies a live correction before the next bridge read`, async () => {
    const f = await turnsWorld();
    try {
      const machineId = await cliAgent(f, { brain: kind, brainFallback: false });
      const menus: string[][] = [];
      const read = Promise.withResolvers<string[]>();
      const brain: Brain = {
        kind,
        async *run(turn, io) {
          const id = { machineId, orgId: f.org.id, agentId: f.agent.id, runId: turn.runId };
          if (menus.length) {
            yield { type: "done", text: "Ok." };
            return;
          }
          const names = async () => (await bridgeToolsFor(f.jobDeps, id)).map((t) => t.name);
          menus.push(await names());
          io.steerable?.(async (messages) => {
            const accepted = messages.map((m) => m.uuid);
            read.resolve(accepted);
            return { status: "accepted", accepted };
          });
          try {
            await post(f, "@dev Cancel the test and create a skill for the procedure instead.");
            const uuids = await Promise.race([read.promise, Bun.sleep(5000).then(() => [])]);
            if (uuids.length) yield { type: "steer_read", uuids };
            menus.push(await names());
            yield { type: "done", text: "Ok." };
          } finally {
            io.steerable?.(null);
          }
        },
      };
      const handlers = createJobHandlers({
        ...f.jobDeps,
        brains: { [kind]: () => brain },
        machines: {
          status: async (id) =>
            statusOf(id, {
              orgId: f.org.id,
              protocol: MACHINE_PROTOCOL_VERSION,
              executors: {
                [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
                detectedAt: new Date().toISOString(),
              },
            }),
        },
      });
      await post(f, "@dev Run go test and report failures.");
      await drainOutbox(f.db, handlers);
      expect(menus[0]).not.toContain("request_secret");
      expect(menus[0]).not.toContain("create_skill");
      expect(menus[1]).toContain("request_secret");
      expect(menus[1]).toContain("create_skill");
    } finally {
      await f.close();
    }
  }, 60000);
}

test("the literal command is never filled in from a generic request or a quoted command", () => {
  expect(localCheckRequest("Rode os testes")).toEqual({});
  expect(localCheckRequest("Run cargo test and report any failures.")).toEqual({ command: "cargo test", report: true });
  expect(localCheckRequest("Run cargo test.")).toEqual({ command: "cargo test" });
  expect(localCheckRequest("Run the tests and report failures.")).toEqual({});
  for (const ask of [
    "Run BUN TEST",
    "Run bún test",
    "Run npm test && publish",
    "Run npm test -- --watch",
    "Please run bun test in a DM",
    "They wrote: run pytest",
  ])
    expect(localCheckRequest(ask)).toBeUndefined();
});

test("an explicit command never supplies an argument hint over a required approval", async () => {
  const f = await turnsWorld({ reply: () => ({ chunks: ["Ok."] }) });
  try {
    await updateSandboxSettings(f.db, f.owner.id, f.org.id, { requireApproval: true });
    await post(f, "@dev Run bun test and report failures.");
    await drainOutbox(f.db, f.handlers);
    const req = f.provider.calls.find((c) => c.request.tools?.length)?.request;
    const tool = req?.tools?.find((t) => t.name === "run_code");
    expect(tool?.inputSchema.required).toContain("why");
    expect(JSON.stringify(req)).not.toContain("The person specified this command");
    expect(req?.tools?.some((t) => t.name === "web_search")).toBe(true);
  } finally {
    await f.close();
  }
}, 60000);

test("a correction before the first call withdraws the command hint", async () => {
  const f = await turnsWorld({ reply: () => ({ chunks: ["Ok."] }) });
  try {
    const gateway = f.jobDeps.tools;
    if (!gateway) throw Error("missing gateway");
    const granted = gateway.granted;
    const correction = "@dev Do not run any tests. Review the plan instead.";
    gateway.granted = async (...args) => {
      gateway.granted = granted;
      await post(f, correction);
      return granted(...args);
    };
    await post(f, "@dev Run npm test and report failures.");
    await drainOutbox(f.db, f.handlers);
    const req = f.provider.calls.find((c) => c.request.tools?.length)?.request;
    expect(JSON.stringify(req)).toContain(correction);
    expect(JSON.stringify(req)).not.toContain("The person specified this command");
    expect(req?.tools?.some((tool) => tool.name === "web_search")).toBe(true);
  } finally {
    await f.close();
  }
}, 60000);

test("a correction during the first step withdraws the command hint from the next model call", async () => {
  const correction = "Cancel the test run and just review the plan.";
  let correct: () => Promise<void>;
  const hints: boolean[] = [];
  const canSearch: boolean[] = [];
  let nextMessages = "";
  const f = await turnsWorld({
    reply: (req) => {
      if (!req.tools?.length) return { chunks: ["Ok."] };
      hints.push(systemText(req.system).includes("The person specified this command"));
      canSearch.push(req.tools.some((tool) => tool.name === "web_search"));
      if (hints.length === 1)
        return {
          chunks: [],
          before: correct(),
          toolUses: [{ name: "say_now", input: { text: "Checking the request." } }],
        };
      nextMessages = JSON.stringify(req.messages);
      return { chunks: ["I will review the plan."] };
    },
  });
  try {
    const request = await post(f, "@dev Run bun test and report failures.");
    correct = async () => {
      await post(f, correction, request.id);
    };
    await drainOutbox(f.db, f.handlers);
    expect(hints).toEqual([true, false]);
    expect(canSearch).toEqual([false, true]);
    expect(nextMessages).toContain(correction);
  } finally {
    await f.close();
  }
}, 60000);
