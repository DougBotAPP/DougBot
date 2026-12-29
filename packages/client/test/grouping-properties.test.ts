import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import type { ManagedTask, TaskWait } from "../src/api/types";
import { groupByChannel } from "../src/lib/search-filters";
import { taskWaitGroups } from "../src/lib/task-manager";

const part = pick(["", "a", "b", ":", "a:b", "__proto__", "💬"]);
test("a channel's results keep every hit in encounter order and the first channel wins", () => {
  forAll(array(array(part, { max: 3 }), { max: 80 }), (rows) => {
    const hits = rows.map((channelIds, i) => ({ channelIds, i }));
    const keys = new Set(hits.map((h) => h.channelIds[0] ?? ""));
    const groups = groupByChannel(hits);
    expect(groups).toEqual([...keys].map((id) => [id, hits.filter((h) => (h.channelIds[0] ?? "") === id)]));
    for (const [, list] of groups) for (const h of list) expect(hits[h.i]).toBe(h);
  });
});

function task(i: number, over: Partial<TaskWait>): ManagedTask {
  return {
    runId: String(i),
    held: "plan",
    status: "waiting_input",
    wait: {
      code: "usage_pause",
      key: "plan:a",
      model: null,
      plan: "Claude",
      scope: null,
      percent: 92,
      window: "weekly",
      canContinue: true,
      resetsAt: null,
      ...over,
    },
  } as ManagedTask;
}

test("f4094b7d17 4acb668ccd a pause keeps its own progress, reset and only the permitted runs", () => {
  forAll(array(record({ canContinue: bool, percent: int(0, 100), skip: bool }), { min: 2, max: 100 }), (rows) => {
    const tasks = rows.map(({ canContinue, percent, skip }, i) =>
      task(i, { canContinue, percent, scope: skip ? "region" : null, resetsAt: "2026-12-29T01:00:00Z" }),
    );
    const kept = tasks.filter((x) => !x.wait?.scope);
    const groups = taskWaitGroups(tasks);
    if (kept.length < 2) return expect(groups).toEqual([]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.tasks).toEqual(kept);
    expect(groups[0]?.continuable).toEqual(kept.filter((x) => x.wait?.canContinue).map((x) => x.runId));
    expect(groups[0]?.wait).toEqual({
      ...(kept[0]?.wait as TaskWait),
      percent: Math.max(...kept.map((x) => x.wait?.percent ?? 0)),
    });
  });
});

test("a colon inside a limit identifier or model cannot merge unrelated waits", () => {
  forAll(record({ a: part, b: part, c: part }), ({ a, b, c }) => {
    const x = { key: `plan:${a}:${b}`, model: c };
    const y = { key: `plan:${a}`, model: `${b}:${c}` };
    const groups = taskWaitGroups([task(0, x), task(1, y), task(2, y), task(3, x)]);
    expect(groups.map((g) => g.continuable)).toEqual([
      ["0", "3"],
      ["1", "2"],
    ]);
  });
});

test("a model chosen automatically and a pinned namesake have distinct wait explanations", () => {
  forAll(part, (model) => {
    const p = { code: "plan_limit", scope: "model" as const, model };
    expect(taskWaitGroups([task(0, p), task(1, { ...p, auto: true })])).toEqual([]);
  });
});
