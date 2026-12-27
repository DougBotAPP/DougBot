import { afterEach, expect, test } from "bun:test";
import { and, asc, eq, inArray, schema } from "@dougbot/db";
import { collectWorkSteps, summarizeWorkSteps } from "../src/context/skill-suggestion";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const call = (runId: string, toolUseId: string) => ({
  runId,
  kind: "tool_call",
  data: { toolUseId, name: "search", input: { query: "cache" } },
});
const result = (runId: string, toolUseId: string, isError = false) => ({
  runId,
  kind: "tool_result",
  data: { toolUseId, isError },
});
test("skill review matches failures by run and real tool id, including interleaved runs", () => {
  expect(
    summarizeWorkSteps([call("a", "1"), call("b", "1"), result("a", "1", true), result("b", "unknown", true)]),
  ).toEqual([{ step: "search cache", failed: true }, { step: "search cache" }]);
  expect(summarizeWorkSteps([call("a", ""), call("b", ""), result("a", "", true)])).toEqual([
    { step: "search cache", failed: true },
    { step: "search cache" },
  ]);
});
test("skill evidence counts adjacent successes and preserves failure, retry and incomplete work", () => {
  const trace = [
    call("a", "1"),
    result("a", "1"),
    call("a", "2"),
    result("a", "2"),
    call("a", "3"),
    result("a", "3", true),
    call("a", "4"),
    result("a", "4"),
    call("a", "5"),
  ];
  expect(summarizeWorkSteps(trace)).toEqual([
    { step: "search cache", attempts: 2 },
    { step: "search cache", failed: true },
    { step: "search cache" },
    { step: "search cache" },
  ]);
});

test("collectWorkSteps SQL projection matches full-row summarizeWorkSteps across edge cases and large payloads", async () => {
  const fx = await setup();
  f = fx;
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: Bun.randomUUIDv7(),
      triggerMessageId: Bun.randomUUIDv7(),
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning();
  if (!run) throw new Error("no run");

  const hugeOk = "stdout line ".repeat(4_000);
  const steps: { kind: "tool_call" | "tool_result"; data: Record<string, unknown> }[] = [
    // Large successful tool output must be skipped in SQL while preserving completed status.
    { kind: "tool_call", data: { toolUseId: "c1", name: "write_file", input: { path: "/app/a.ts", content: hugeOk } } },
    { kind: "tool_result", data: { toolUseId: "c1", isError: false, content: hugeOk } },
    // Adjacent identical successful call collapses attempts.
    { kind: "tool_call", data: { id: "c2", name: "write_file", input: { path: "/app/a.ts" } } },
    { kind: "tool_result", data: { id: "c2", isError: false, content: "ok" } },
    // Non-string command shadows path (`input.command ?? input.path`), matching JS ?? semantics.
    { kind: "tool_call", data: { callId: "c3", name: "run", input: { command: 42, path: "/ignored" } } },
    {
      kind: "tool_result",
      data: {
        toolUseId: 99,
        callId: "c3",
        isError: true,
        content: `   Error with token sk-ant-secretvalue1234567890 ${"detail ".repeat(400)}`,
      },
    },
    // `error: true` + `errorMessage` fallback when `content` is not a string.
    {
      kind: "tool_call",
      data: { toolUseId: "c4", name: "fetch", input: { command: null, url: "https://example.com" } },
    },
    {
      kind: "tool_result",
      data: { toolUseId: "c4", error: true, content: [{ type: "text" }], errorMessage: "timeout" },
    },
    // Missing `isError` keeps step uncompleted (not collapsed with next).
    { kind: "tool_call", data: { toolUseId: "c5", name: "search", input: { query: "docs" } } },
    { kind: "tool_result", data: { toolUseId: "c5", content: "unmarked" } },
  ];

  await fx.db.insert(schema.agentRunSteps).values(
    steps.map((s, idx) => ({
      orgId: fx.org.id,
      runId: run.id,
      seq: idx + 1,
      kind: s.kind,
      data: s.data,
    })),
  );

  const projected = await collectWorkSteps(fx.db, fx.org.id, [run.id]);
  const fullRows = await fx.db
    .select({
      runId: schema.agentRunSteps.runId,
      kind: schema.agentRunSteps.kind,
      data: schema.agentRunSteps.data,
    })
    .from(schema.agentRunSteps)
    .where(
      and(
        eq(schema.agentRunSteps.orgId, fx.org.id),
        inArray(schema.agentRunSteps.runId, [run.id]),
        inArray(schema.agentRunSteps.kind, ["tool_call", "tool_result"]),
      ),
    )
    .orderBy(asc(schema.agentRunSteps.createdAt), asc(schema.agentRunSteps.seq));
  const reference = summarizeWorkSteps(fullRows);

  expect(projected).toEqual(reference);
  expect(projected[0]).toEqual({ step: "write_file /app/a.ts", attempts: 2 });
  expect(projected[1]?.step).toBe("run");
  expect(projected[1]?.failed).toBe(true);
  expect(projected[1]?.error).not.toContain("sk-ant-secretvalue");
  expect(projected[1]?.error).toContain("••••");
  expect(projected[2]).toEqual({ step: "fetch https://example.com", failed: true, error: "timeout" });
});
