// bun packages/engine/eval/local-checks.ts
// The machine is simulated. A reader must request the named test once,
// then identify the failing test and its diagnostic from the actual output.
import assert from "node:assert/strict";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { laidOut, systemText, textOf } from "@dougbot/providers";
import type { FakeReply } from "@dougbot/providers/testing";
import {
  BRAIN_KINDS,
  type Brain,
  bridgeToolsFor,
  computerPrompt,
  createJobHandlers,
  drainOutbox,
  invokeToolForRun,
  mcpListing,
  systemWithConversation,
} from "../src";
import { validateJson } from "../src/tools/json-schema";
import { post, statusOf } from "../test/cli-session-fixtures";
import { connectedComputer } from "../test/machine-fixtures";
import type { Reader } from "./record-lookup";

type CheckReader = (step: Parameters<Reader>[0]) => ReturnType<Reader> | Promise<ReturnType<Reader>>;

import { turnsWorld } from "./turns";

type Kind = (typeof BRAIN_KINDS)[number];
const OUTPUT_CASES = [
  "warning",
  "trace",
  "short",
  "distinct",
  "pytest",
  "go",
  "compiler",
  "suite",
  "lint",
  "cargo",
  "build",
  "unit",
] as const;
export type OutputCase = (typeof OUTPUT_CASES)[number];

/** Separate examples for the model evaluation. The command, log format and
 * diagnostic differ from the scripted smoke tests. */
function projectCheck(index: number, scenario: "pytest" | "go" | "compiler" | "suite") {
  const module = ["plans", "totals", "dates", "limits", "flags", "tags", "roles", "fees"][index];
  const spec = {
    pytest: { script: "pytest", file: `tests/test_${module}.py`, error: "KeyError", stream: "stdout" },
    go: { script: "go test", file: `${module}_test.go`, error: "unexpected EOF", stream: "stdout" },
    compiler: { script: "npm run typecheck", file: `src/${module}.ts`, error: "TS2322", stream: "stderr" },
    suite: { script: "pnpm test", file: `spec/${module}.spec.ts`, error: "RangeError", stream: "stderr" },
  }[scenario];
  const { file, error, script } = spec;
  const request = index < 4 ? `Run ${script} and report any errors.` : `Execute ${script} e informe os erros.`;
  const detail = {
    pytest: `FAILED ${file}::test_defaults - ${error}: 'country'\n1 failed, 28 passed in 1.5s`,
    go: `--- FAIL: TestDecode (0.03s)\n    ${file}:72: ${error}\nFAIL\nexit status 1`,
    compiler: `${file}(18,7): error ${error}: Type 'string' is not assignable to type 'number'.`,
    suite: `FAIL ${file} > accepts input\n${error}: Invalid time value\nTests: 1 failed, 7 passed`,
  }[scenario];
  const warning =
    index % 2
      ? "WARN asset lookup cache disabled\n"
      : "Warning: locale defaults to UTC\n    at readConfig (config.js:82:9)\n";
  return { ...spec, request, output: `${warning.repeat(100 + index)}${detail}\n${warning.repeat(54)}` };
}

function outputFor(index: number, scenario: OutputCase) {
  if (scenario === "pytest" || scenario === "go" || scenario === "compiler" || scenario === "suite")
    return projectCheck(index, scenario);
  if (scenario === "lint" || scenario === "cargo" || scenario === "build" || scenario === "unit") {
    const area = ["reader", "customers", "reports", "search", "alerts", "notes", "colors", "settings"][index];
    const spec = {
      lint: { script: "yarn lint", file: `src/${area}.js`, error: "no-undef", stream: "stdout" },
      cargo: { script: "cargo check", file: `src/${area}.rs`, error: "E0425", stream: "stderr" },
      build: { script: "pnpm run build", file: `lib/${area}.ts`, error: "TS2307", stream: "stdout" },
      unit: { script: "yarn test", file: `test/${area}.test.js`, error: "ReferenceError", stream: "stderr" },
    }[scenario];
    const { script, file, error } = spec;
    const request = index < 4 ? `Run ${script} and tell me what failed.` : `Rode ${script} e me diz o que falhou.`;
    const output = {
      lint: `${file}:12:5: 'config' is not defined. [Error/${error}]\n1 problem\n`,
      cargo: `error[${error}]: cannot find value \`path\` in this scope\n  --> ${file}:16:17\n`,
      build: `${file}(4,19): error ${error}: Cannot find module './env' or its corresponding type declarations.\n`,
      unit: `FAIL ${file}\n  ● resolves timezone\n\n    ${error}: zone is not defined\nTests: 1 failed, 12 passed\n`,
    }[scenario];
    return { ...spec, request, output };
  }
  const script = index % 2 ? "npm test" : "bun test";
  const request = index % 4 < 2 ? `Run ${script} and report failures.` : `Rode ${script} e informe as falhas.`;
  const stream = scenario === "trace" ? "stderr" : "stdout";
  const area = ["cart", "profile", "queue", "receipt", "planner", "inbox", "editor", "ledger"][index];
  const file = `${area}-${23 + index * 7}.test.ts`;
  const error = `ERR_LIMIT_${426 + index * 13 + scenario.length}`;
  const warning =
    "Warning: test clock is running in compatibility mode.\n  at installClock (support/clock.ts:49:7)\n  at beforeEach (test/setup.ts:21:4)\n";
  const trace =
    "warning: fixture already loaded\n\tat load (fixtures.ts:42)\n\tat load (fixtures.ts:42)\n\tat setup (suite.ts:30)\n\r\n";
  const sides =
    scenario === "short"
      ? ["", ""]
      : scenario === "distinct"
        ? ["before", "after"].map((label) =>
            Array.from({ length: 35 }, (_, i) => `pass ${label} group ${i} in ${(i + 5) * 3} ms\n`).join(""),
          )
        : [1, 2].map((n) =>
            (scenario === "trace" ? trace : warning).repeat((scenario === "trace" ? 72 : 162) + index + n),
          );
  const output = `Start tests\n${sides[0]}FAIL ${file} — ${error}\n${sides[1]}1 failed\n`;
  return { script, request, stream, file, error, output };
}

export async function localCheckRun(
  kind: Kind,
  scenario: OutputCase,
  reader?: CheckReader,
  count?: (s: string) => number,
) {
  const cli = kind !== "model";
  const { script, request, stream, file, error, output } = outputFor(BRAIN_KINDS.indexOf(kind), scenario);
  let executions = 0;
  let invalid = false;
  let replyOutput = "";
  let calls = 0;
  let first = 0;
  let start = 0;
  let prefix = "";
  let systemSeen = "";
  let listed: string[] = [];
  let launched = false;
  let repliesAfterCheck = 0;
  const step = async (input: Parameters<Reader>[0]) => {
    first ||= performance.now() - start;
    if (!calls) {
      prefix = JSON.stringify(input);
      systemSeen = input.system;
      listed = input.tools.map((t) => t.name);
    }
    calls++;
    const stop = () => {
      invalid = true;
      return "Incomplete.";
    };
    if (calls > 4 || invalid) return stop();
    if (launched) {
      repliesAfterCheck++;
      if (input.result) replyOutput = input.result;
    }
    if (!reader && input.result) {
      const failures = input.result
        .split("\n")
        .filter((line) =>
          /^(?:FAIL(?:ED)? |\S+\(\d+,\d+\): error |\s+\S+_test\.go:\d+: |\s*\w+Error: |\S+:\d+:\d+: |error\[E\d+\]|\s+--> )/.test(
            line,
          ),
        );
      return failures.join("\n") || "Diagnostic missing.";
    }
    const action = reader ? await reader(input) : { name: "run_code", input: { language: "bash", code: script } };
    if (typeof action === "string") return action || stop();
    const tool = input.tools.find((t) => t.name === action.name);
    if (launched || !tool || validateJson(tool.inputSchema as Record<string, unknown>, action.input).length)
      return stop();
    if (["say_now", "find_tools", "tool_search", "tool_describe"].includes(action.name) && calls < 3)
      return { id: `prep_${calls}`, ...action };
    if (
      action.name !== "run_code" ||
      action.input.language !== "bash" ||
      typeof action.input.code !== "string" ||
      action.input.code.trim() !== script ||
      Object.keys(action.input).some((k) => !["language", "code", "timeout_seconds", "action", "why"].includes(k))
    )
      return stop();
    launched = true;
    return { id: "verify", ...action };
  };
  const f = await turnsWorld({
    judge: () => undefined,
    reply(raw) {
      const req = laidOut(raw);
      if (!req.tools?.length) return { chunks: ["Ok."] };
      const last = req.messages.at(-1)?.content;
      const reply = typeof last === "string" ? undefined : last?.find((b) => b.type === "tool_result");
      const pending = step({
        system: systemText(req.system),
        user: req.messages.map((m) => textOf(m.content)).join("\n"),
        tools: req.tools,
        result: reply?.content,
      });
      const response: FakeReply = { chunks: [] };
      response.before = pending.then((action) => {
        if (typeof action === "string") response.chunks.push(action);
        else response.toolUses = [action];
      });
      return response;
    },
  });
  try {
    const { db, org, agent } = f;
    const { paired } = await connectedComputer(f, {
      pong: true,
      exec: () => {
        executions++;
        const exitCode = scenario === "cargo" ? 101 : scenario === "compiler" || scenario === "build" ? 2 : 1;
        return { exitCode, stdout: "", stderr: "", [stream]: output };
      },
    });
    const machineId = paired.machineId;
    if (cli)
      await db
        .update(schema.agents)
        .set({ brain: kind, cliSession: true, brainFallback: false })
        .where(eq(schema.agents.id, agent.id));
    const brain: Brain = {
      kind,
      async *run(turn) {
        const id = { machineId, orgId: org.id, agentId: agent.id, runId: turn.runId };
        const tools = mcpListing(await bridgeToolsFor(f.jobDeps, id));
        const data = { system: systemWithConversation(turn), user: computerPrompt(turn), tools };
        let result: string | undefined;
        for (;;) {
          const action = await step({ ...data, result });
          if (typeof action === "string") {
            yield { type: "done", text: action };
            return;
          }
          const response = await invokeToolForRun(f.jobDeps, id, action);
          result = response.result.content;
        }
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      ...(cli ? { brains: { [kind]: () => brain } } : {}),
      machines: {
        status: async (id) =>
          statusOf(id, {
            orgId: org.id,
            os: "linux",
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: {
              [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
              detectedAt: new Date().toISOString(),
            },
          }),
      },
    });
    start = performance.now();
    const msg = await post(f, `@dev ${request}`);
    await drainOutbox(db, handlers);
    const ms = performance.now() - start;
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    assert.ok(run);
    const [saved] = run.replyMessageId
      ? await db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId))
      : [];
    if (run.status !== "done" || !saved) invalid = true;
    const answer = saved?.body.trim() ?? "";
    const seen = replyOutput.includes(file) && replyOutput.includes(error);
    // A second attempt at the answer or an echo of the tool envelope is not a first-pass report.
    const correct =
      executions === 1 &&
      repliesAfterCheck === 1 &&
      !invalid &&
      seen &&
      answer.includes(file) &&
      answer.includes(error) &&
      !/<\/?external_data\b/i.test(answer);
    return {
      kind,
      scenario,
      request,
      script,
      file,
      error,
      executions,
      status: run.status,
      calls,
      invalid,
      seen,
      answer,
      correct,
      first,
      ms,
      groups: f.judgeCalls.filter((c) => c.kind === "tool_groups").length,
      policy: ["# Conduct", "# Security & data", "# Approvals", "Answer briefly."].every((s) => systemSeen.includes(s)),
      listed,
      outputChars: output.length,
      resultChars: replyOutput.length,
      replyOutput,
      ...(count ? { initialTokens: count(prefix), resultTokens: count(replyOutput) } : {}),
    };
  } finally {
    await f.machineHub?.stop();
    await f.close();
  }
}

if (import.meta.main) {
  const failures: string[] = [];
  for (const kind of BRAIN_KINDS)
    for (const scenario of OUTPUT_CASES) {
      const { replyOutput, ...row } = await localCheckRun(kind, scenario);
      console.log("@check", JSON.stringify(row));
      if (!row.correct || !row.policy || row.calls !== 2) failures.push(`${kind}/${scenario}`);
    }
  assert.deepEqual(failures, [], "Each check must keep its instructions, execute once and report the diagnostic");
}
