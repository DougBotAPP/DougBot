import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { interruptedTurnPrompt } from "../src/executor";
import { continueWork, replyWork, turnWork } from "../src/run-work";
import { setupEach } from "./fixtures";
import { runContext } from "./mail-fixtures";

const setup = setupEach(afterEach);
const { agentRunSteps } = schema;
type Step = { kind: "tool_call" | "tool_result"; data: Record<string, unknown>; at?: number };
const call = (name: string, toolUseId: string, fields = {}): Step => ({
  kind: "tool_call",
  data: { name, toolUseId, ...fields },
});
const result = (name: string, toolUseId: string, fields = {}): Step => ({
  kind: "tool_result",
  data: { name, toolUseId, ...fields },
});

async function start() {
  const f = await setup();
  const { runId, orgId } = await runContext(f);
  const { db } = f;
  const run = { id: runId, orgId, createdAt: new Date() };
  const replace = async (steps: Step[]) => {
    await db.delete(agentRunSteps).where(eq(agentRunSteps.runId, runId));
    if (steps.length)
      await db.insert(agentRunSteps).values(
        steps.map(({ kind, data, at }, i) => ({
          kind,
          data,
          orgId,
          runId,
          seq: i + 1,
          createdAt: new Date(100000 + (at ?? i * 10)),
        })),
      );
  };
  return { db, run, replace, agentId: f.agent.id };
}

test("875eaf2126 8e1e00c201: silent calls and permission polls never add a step under any supported prefix", async () => {
  const { db, run, replace } = await start();
  const { result: empty, queries } = await countQueries(() => replyWork(db, run, false));
  expect(queries).toBe(0);
  expect(empty).toMatchObject({ steps: 0, calls: [] });
  for (const prefix of ["", "mcp__agentes__", "default_api:"]) {
    const hidden = ["react", "say_now", "set_goal", "finish_stage", "find_tools", "mail_find_tools", "use_tool"].map(
      (n, i) => call(prefix + n, String(i)),
    );
    hidden.push(call(`${prefix}permission_prompt`, "poll", { input: { request_id: "old" } }));
    for (const steps of [hidden, [...hidden].reverse()]) {
      await replace(steps);
      expect(await replyWork(db, run)).toMatchObject({ steps: 0, calls: [] });
    }
  }
});

test("bec767a7df a71a1389a9: time only the visible call's own later result, with or without a screen card", async () => {
  const { db, run, replace } = await start();
  const name = "permission_prompt";
  const timed = call(name, "real");
  for (const screen of ["", "browser_open", "mcp__agentes__desktop_read"]) {
    for (const ms of [-1, 0, 9, 777])
      for (const isError of [false, true]) {
        await replace([
          call(name, "poll", { input: { request_id: "old" } }),
          result(name, "poll", { isError: !isError }),
          result(name, "real", { isError: !isError }),
          ...(screen ? [call(screen, "screen")] : []),
          { ...timed, at: 100 },
          result(name, "other", { isError: !isError }),
          { ...result(name, "real", { isError }), at: 100 + ms },
        ]);
        const work = await replyWork(db, run);
        expect(work.steps).toBe(screen ? 2 : 1);
        const detail = screen ? work.calls.at(-1) : work;
        expect(detail?.ms).toBe(Math.max(0, ms));
        expect(detail?.failed).toBe(isError ? true : undefined);
        if (screen) expect(work.ms).toBeUndefined();
      }
  }
  for (const id of [null, undefined, "", 7]) {
    await replace([call("a", "x", { toolUseId: id }), result("a", "x", { toolUseId: id })]);
    expect((await replyWork(db, run)).ms).toBeUndefined();
  }
});

test("ab39038647: preserve first-use order and count every step before the twelve-logo limit", async () => {
  const { db, run, replace } = await start();
  for (const n of [1, 2, 11, 12, 13, 35])
    for (const repeat of [1, 3]) {
      const apps = Array.from({ length: n }, (_, i) => `app${n - i}`);
      const steps = apps.flatMap((service, i) =>
        Array.from({ length: repeat }, (_, j) =>
          call(`tool${repeat - j}`, `${i}:${j}`, { service, connector: "Mail" }),
        ),
      );
      await replace(steps);
      const work = await replyWork(db, run);
      expect(work.steps).toBe(n * repeat);
      expect(work.calls).toEqual(
        apps.slice(0, 12).map((service) => ({ name: "tool1", n: repeat, service, connector: "Mail" })),
      );
      expect(work.ms).toBeUndefined();
    }
});

test("6116a7a1b5 5494e1c0f1: only completed work resumes, with the last twenty distinct steps in first-use order", async () => {
  const { db, run, replace } = await start();
  for (const n of [0, 1, 19, 20, 21, 64]) {
    const ids = Array.from({ length: n }, (_, i) => String(i));
    const history = ids.flatMap((id, i) => [
      call("Bash", id, { input: { command: `cmd ${i}` } }),
      ...(i % 3 === 0 ? [] : [result("Bash", id, { content: `   done\n${i}`, isError: i % 3 === 1 })]),
    ]);
    await replace([
      call("older", "old"),
      result("older", "old"),
      ...history,
      call("say_now", "talk"),
      result("say_now", "talk"),
    ]);
    const work = await turnWork(db, run, 2, []);
    expect(work.executed.map((c) => c.label)).toEqual(
      ids.filter((id) => Number(id) % 3 === 2).map((id) => `Bash (cmd ${id})`),
    );
    const steps = await work.capture();
    expect(steps.map((s) => s.id)).toEqual(ids.slice(-20));
    for (const step of steps) {
      const i = Number(step.id);
      expect(step.status).toBe(i % 3 === 0 ? "interrupted" : i % 3 === 1 ? "failed" : "completed");
      expect(step.summary).toBe(i % 3 ? `done ${i}` : undefined);
    }
  }
});

test("an interrupted turn takes one snapshot, keeps the runner's updates and separates missing IDs from real ones", async () => {
  const { db, run, replace } = await start();
  await replace([
    call("Edit", "first", { input: { path: "a" } }),
    result("Edit", "first", { content: "old" }),
    call("Bash", "x", { toolUseId: null }),
    call("Read", "call:1"),
    call("mcp__agentes__say_now", "talk"),
    result("spoken", "talk"),
  ]);
  const reports = [{ id: "first", name: "Edit", input: { path: "b" }, result: { content: "latest" } }];
  const work = await turnWork(db, run, 0, reports);
  await db.insert(agentRunSteps).values({
    runId: run.id,
    orgId: run.orgId,
    kind: "tool_call",
    seq: 7,
    data: { name: "later", toolUseId: "later" },
  });
  expect(work.executed).toEqual([{ name: "Edit", label: "Edit (b)" }]);
  expect((await work.capture()).map((s) => [s.label, s.summary])).toEqual([
    ["Edit (b)", "latest"],
    ["Bash", undefined],
    ["Read", undefined],
  ]);
  const other = await turnWork(db, { ...run, orgId: crypto.randomUUID() }, 0, []);
  expect(other.executed).toEqual([]);
  expect(await other.capture()).toEqual([]);
  expect(await replyWork(db, { ...run, orgId: crypto.randomUUID() })).toMatchObject({ steps: 0, calls: [] });
});

test("bfebc98f90 ff0b110b08: drops keep prior work, with separate budgets for early drops and server restarts", () => {
  const events = ["restart", "early", "drop"] as const;
  const steps = [{ id: "1", name: "write", label: "write", status: "completed" as const, summary: "sent" }];
  for (let code = 0; code < 3 ** 5; code++) {
    let state = continueWork(undefined, "original", ["write"], "plan_limit", steps);
    const history: string[] = [];
    for (let i = 0; i < 5; i++) {
      const cause = events[Math.floor(code / 3 ** i) % 3] ?? "drop";
      history.push(cause);
      state = continueWork(state, "other", ["write", cause], cause);
      expect(state).toEqual({
        prompt: "original",
        executed: ["write", ...new Set(history)],
        steps,
        drops: history.filter((x) => x === "drop").length,
        ...(history.includes("early") ? { early: history.filter((x) => x === "early").length } : {}),
        ...(cause === "restart" ? { cause } : {}),
      });
      const prompt = interruptedTurnPrompt(state, "extra");
      expect(prompt.includes("the server restarted")).toBe(cause === "restart");
      expect(prompt).toContain("write [completed]: sent");
      expect(prompt.endsWith("original\n\nextra")).toBe(true);
    }
  }
});

test("capture keeps JSON-like text intact, masks references and truncates only between characters", async () => {
  const { db, run, replace, agentId } = await start();
  const token = `sk-${"X".repeat(45)}`;
  const fields = { orgId: run.orgId, runId: run.id, agentId, source: "tool" as const };
  await db.insert(schema.teamActions).values([
    { ...fields, tool: "send", summary: `   delivered\n  ${token}`, ref: "ref" },
    { ...fields, tool: "edit", summary: `${"x".repeat(298)}🐳more`, ref: "path" },
  ]);
  const text = ["0", "true", "null", '{"a":1}', "🐳".repeat(170)];
  for (const prefix of ["", "default_api:", "mcp__agentes__"]) {
    await replace([
      ...text.flatMap((id, i) => [
        call("send", id, { input: { path: String(i) } }),
        result("send", id, { content: id }),
      ]),
      call("edit", "edit"),
      result("edit", "edit", { content: 42 }),
      call("edit", "other"),
      call(`${prefix}say_now`, "speech"),
      result("spoken", "speech"),
    ]);
    const work = await turnWork(db, run, 0, [
      { id: "s", name: `${prefix}say_now` },
      { id: "failed", name: "check", result: { isError: true, content: "failed" } },
    ]);
    const steps = await work.capture();
    expect(steps.map((s) => s.id)).toEqual([...text, "edit", "other", "failed"]);
    expect(steps.slice(0, 5).map((s) => s.summary)).toEqual([...text.slice(0, 4), `${"🐳".repeat(149)}…`]);
    for (const step of steps.slice(0, 5)) expect(step.externalRef).toBe("delivered •••• (ref)");
    expect(steps[5]?.summary).toBeUndefined();
    expect(steps[5]?.externalRef).toBe(`${"x".repeat(298)}…`);
    expect(steps[6]?.externalRef).toBeUndefined();
    expect(steps[7]?.status).toBe("failed");
    expect(work.executed.at(-1)?.name).toBe("check");
    for (const n of [0, 1, 11, 12, 13, 20, 25]) {
      const prior = Array.from({ length: n }, (_, i) => ({
        id: String(i),
        name: "prior",
        label: "prior",
        status: "completed" as const,
      }));
      const cut = await work.resume(
        { prompt: "p", executed: ["prior", "edit"], drops: 2, early: 5, steps: prior },
        "ignored",
        "timeout",
      );
      expect(cut.steps).toEqual([...prior, ...steps].slice(-20));
      expect(cut.executed).toEqual(["prior", "edit", ...text.map((_, i) => `send (${i})`), "check"]);
      expect(cut).toMatchObject({ prompt: "p", cause: "timeout", drops: 2, early: 5 });
    }
  }
});
