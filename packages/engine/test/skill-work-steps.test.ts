import { expect, test } from "bun:test";
import { summarizeWorkSteps } from "../src/context/skill-suggestion";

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
