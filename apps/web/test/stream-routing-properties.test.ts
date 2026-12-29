import { expect, test } from "bun:test";
import { type ChannelEvent, onlyChangedRun, type StreamsState } from "@dougbot/client";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { createStreamsStore, watchTabReturn } from "@/realtime/context";
import { createBridgeStore, threadSlice } from "@/realtime/live-context";

const row = { agentId: "a", channelId: "c", threadId: "t", runId: "r", status: "running" as const };
const key = threadSlice("c", "t");

test("a stale unsubscribe never cancels a later registration of the same listener", () => {
  exhaust(product([false, true], ["run", "slice"], [false, true]), ([bridged, kind, peer]) => {
    const source = createStreamsStore();
    const bridge = createBridgeStore(() => {});
    const store = bridged ? bridge.store : source;
    const listen = (fn: () => void) => (kind === "run" ? store.subscribeRun("r", fn) : store.subscribeSlice(key, fn));
    let calls = 0;
    const tick = () => calls++;
    const other = peer ? listen(() => {}) : undefined;
    const stale = listen(tick);
    stale();
    const stop = listen(tick);
    if (bridged) bridge.attach(source);
    calls = 0;
    stale();
    source.reconcile("c", [row]);
    expect(calls).toBe(1);
    if (bridged) {
      const next = createStreamsStore();
      bridge.attach(next);
      calls = 0;
      source.dismiss("r");
      expect(calls).toBe(0);
      next.reconcile("c", [row]);
      expect(calls).toBe(1);
    }
    stop();
    other?.();
    store.dismiss("r");
    expect(calls).toBe(1);
    bridge.attach(null);
  });
});

test("1fdb19d862, 2ba705d5ad: event routing includes every retired guess or old failure and nothing untouched", () => {
  const events = [
    { type: "agent.step", tool: "read" },
    { type: "agent.plan", plan: [] },
    { type: "agent.tool", tool: "edit" },
    { type: "agent.tool.output", stream: "stdout", text: "ok" },
    { type: "agent.typing" },
    { type: "agent.reasoning", text: "think" },
    { type: "agent.draft", key: "d", at: 0, text: "hello" },
    { type: "agent.delta", seq: 1, text: "delta" },
  ] satisfies Partial<ChannelEvent>[];
  const both = [true, false];
  exhaust(product(events, both, both, both, both, both), ([patch, live, flat, guess, failed, background]) => {
    const base = { ...row, threadId: flat ? "" : row.threadId };
    const runs: StreamsState["runs"] = { other: { ...row, agentId: "other", runId: "other" } };
    if (live) runs.r = base;
    if (failed) runs.failed = { ...row, runId: "failed", status: "failed" };
    if (guess)
      for (const id of ["t", "u"]) {
        const runId = `pending:a:${id}`;
        runs[runId] = { ...row, threadId: id, runId, provisional: true };
      }
    const source = createStreamsStore({ runs, finished: {} }, () => 1234);
    const notified: string[] = [];
    const off = [...new Set(["r", ...Object.keys(runs)])].map((id) => source.subscribeRun(id, () => notified.push(id)));
    const event = { ...base, ...patch, background };
    const only = onlyChangedRun(source.get().streams, event);
    source.apply(event);
    const next = source.get().streams.runs;
    const changed = [...new Set([...Object.keys(runs), ...Object.keys(next)])].filter((id) => runs[id] !== next[id]);
    if (only) expect(changed.every((id) => id === only)).toBe(true);
    expect(notified.sort()).toEqual(changed.sort());
    expect(next.other).toBe(runs.other);
    if (next.r) expect(next.r.lastEventAt).toBe(1234);
    for (const stop of off) stop();
  });
});

test("659953e648: one refresh per absence of at least ten seconds, even when mounted in a hidden tab", () => {
  exhaust(
    product([true, false], [0, 1, 9999, 10000, 10001, 60000], [false, true]),
    ([mountedHidden, duration, repeat]) => {
      let now = 0;
      let calls = 0;
      const target = Object.assign(new EventTarget(), {
        visibilityState: mountedHidden ? ("hidden" as const) : ("visible" as const),
      });
      const change = (state: DocumentVisibilityState) => {
        target.visibilityState = state;
        target.dispatchEvent(new Event("visibilitychange"));
      };
      const stop = watchTabReturn(
        () => calls++,
        target,
        () => now,
      );
      if (!mountedHidden) change("hidden");
      now = Math.floor(duration / 2);
      if (repeat) change("hidden");
      now = duration;
      change("visible");
      now += 20000;
      change("visible");
      expect(calls).toBe(duration >= 10000 ? 1 : 0);
      change("hidden");
      now += 10000;
      change("visible");
      stop();
      change("hidden");
      now += 30000;
      change("visible");
      expect(calls).toBe(duration >= 10000 ? 2 : 1);
    },
  );
});

test("overlapping registrations share a single notification until their final cleanup", () => {
  exhaust(product([1, 2, 4], [true, false]), ([count, reverse]) => {
    const source = createStreamsStore();
    const bridge = createBridgeStore(() => {});
    bridge.attach(source);
    let calls = 0;
    const read = () => calls++;
    const handles = Array.from({ length: count }, () => bridge.store.subscribeRun("r", read));
    if (reverse) handles.reverse();
    source.reconcile("c", [row]);
    expect(calls).toBe(1);
    for (const [i, stop] of handles.entries()) {
      stop();
      stop();
      source.apply({ ...row, type: "agent.step", tool: "edit", said: String(i) });
      expect(calls).toBe(Math.min(count, i + 2));
    }
    bridge.attach(null);
  });
});
