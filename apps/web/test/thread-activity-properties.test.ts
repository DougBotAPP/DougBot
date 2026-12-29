import { expect, test } from "bun:test";
import { threadActivityIn } from "@dougbot/client";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { createStreamsStore } from "@/realtime/context";
import { createBridgeStore, threadSlice } from "@/realtime/live-context";

test("a change of reply destination alone reaches structural subscribers, repeated reads stay silent", () => {
  exhaust(product([undefined, true, false], [true, false]), ([before, after]) => {
    const run = { runId: "r", channelId: "c", threadId: "t", agentId: "a", status: "running" as const };
    const store = createStreamsStore({ runs: { r: { ...run, replyInThread: before } }, finished: {} });
    let calls = 0;
    const stop = store.subscribeSlice("streamsStructural", () => calls++);
    store.reconcile("c", [{ ...run, replyInThread: after }]);
    store.reconcile("c", [{ ...run, replyInThread: after }]);
    expect(store.get().streams.runs.r?.replyInThread).toBe(after);
    expect(calls).toBe(before === after ? 0 : 1);
    stop();
  });
});

test("321dcbd3b5: adding roots and changing one thread leaves every other mounted row asleep", () => {
  exhaust(product([1, 4, 50], [false, true]), ([size, reversed]) => {
    const source = createStreamsStore();
    const bridge = createBridgeStore(() => {});
    const store = bridge.store;
    const activity = () => threadActivityIn(store.get().streams, "c");
    const rows = Array.from({ length: size }, (_, i) => ({
      runId: String(i),
      channelId: "c",
      agentId: `a,${i}`,
      threadId: `t=${i}`,
      status: "running" as const,
    }));
    if (reversed) rows.reverse();
    const seen: string[] = [];
    const off = rows.map(({ threadId }) => store.subscribeSlice(threadSlice("c", threadId), () => seen.push(threadId)));
    bridge.attach(source);
    seen.length = 0;
    let panel = 0;
    const stopPanel = store.subscribeSlice(threadSlice("c"), () => panel++);
    source.reconcile("c", rows);
    expect(seen.sort()).toEqual(rows.map((r) => r.threadId).sort());
    seen.length = 0;
    expect(panel).toBe(1);
    const extra = store.subscribeSlice(threadSlice("c", "older"), () => seen.push("older"));
    const changed = rows[0];
    if (!changed) throw new Error("empty timeline");
    source.reconcile("another", [{ ...changed, channelId: "another", runId: "other" }]);
    source.apply({ ...changed, type: "agent.step", tool: "edit" });
    source.apply({ ...changed, type: "agent.tool", tool: "edit", toolUseId: "u" });
    source.apply({ ...changed, type: "agent.tool.output", toolUseId: "u", stream: "stdout", text: "ok" });
    source.apply({ ...changed, type: "agent.plan", plan: [{ text: "check", state: "now" }] });
    expect(source.get().streams.runs[changed.runId]?.plan?.[0]?.text).toBe("check");
    expect(panel).toBe(1);
    expect(seen).toEqual([]);
    source.reconcile(
      "c",
      rows.map((r) => (r === changed ? { ...r, replyInThread: false } : r)),
    );
    expect(seen).toEqual([changed.threadId]);
    expect(panel).toBe(2);
    expect(activity().replying.has(changed.threadId)).toBe(false);
    expect(activity().workers.get(changed.threadId)).toBe(changed.agentId);
    seen.length = 0;
    source.reconcile("c", rows.slice(1));
    expect(seen).toEqual([changed.threadId]);
    for (const stop of off) stop();
    extra();
    stopPanel();
    source.reconcile("c", [{ ...changed, runId: "fresh" }, ...rows.slice(1)]);
    expect(seen).toEqual([changed.threadId]);
    expect(activity().replying.get(changed.threadId)).toEqual([changed.agentId]);
    expect(panel).toBe(3);
    bridge.attach(null);
  });
});

test("each change of activity reaches exactly the affected panel and root", () => {
  const keys = ["a", "a:b", "b:c", "a,b", "a=b", "a\nb", '["a","b"]'];
  const topics = [...product(keys, [undefined, ...keys])].map(([channel, id]) => threadSlice(channel, id));
  expect(new Set(topics).size).toBe(topics.length);
  exhaust(product([true, false], [true, false], keys), ([failed, provisional, root]) => {
    const row = {
      runId: "r",
      agentId: "a",
      threadId: root,
      channelId: "c",
      status: failed ? ("failed" as const) : ("running" as const),
      provisional,
    };
    const store = createStreamsStore({ runs: { r: row }, finished: {} });
    const seen: string[] = [];
    const off = [threadSlice("c"), threadSlice("c", root), threadSlice("else", root)].map((key) =>
      store.subscribeSlice(key, () => seen.push(key)),
    );
    const before = threadActivityIn(store.get().streams, "c");
    expect(before.workers.has(root)).toBe(!failed);
    expect(before.replying.has(root)).toBe(!failed && !provisional);
    store.dismiss("r");
    expect(seen.sort()).toEqual(failed ? [] : [threadSlice("c"), threadSlice("c", root)].sort());
    expect(threadActivityIn(store.get().streams, "c").workers.size).toBe(0);
    for (const stop of off) stop();
  });
});
