import { expect, test } from "bun:test";
import type { ApiClient, ChannelEvent, LiveRun, Message } from "@dougbot/client";
import { array, bool, forAll, int, tuple } from "@dougbot/ui/testing/property";
import { createStreamsStore, reconcileChannelRuns } from "@/realtime/context";

test("da1704920d: HTTP and full events retire exactly the cards shown, across repeated reads and channels", () => {
  forAll(array(tuple(int(0, 2), int(0, 2), int(0, 4), bool), { min: 1, max: 32 }), (inputs) => {
    const store = createStreamsStore();
    const messages: Message[] = [];
    const live = new Map<string, Set<string>>();
    for (const [c, r, i, show] of inputs) {
      const channelId = `c${c}`,
        runId = `r${r}`,
        update = { action: "proposed", itemId: `i${i}`, text: "text", requestedByUserId: "u" };
      store.apply({ type: "memory.updated", channelId, runId, threadId: "t", agentId: "a", update } as ChannelEvent);
      const keys = live.get(channelId) ?? new Set<string>();
      keys.delete(`${runId}:${update.itemId}`);
      keys.add(`${runId}:${update.itemId}`);
      live.set(channelId, keys);
      if (show)
        messages.push({
          id: `m${messages.length}`,
          channelId,
          author: { type: "agent", id: "a" },
          agentRunId: runId,
          meta: { memoryUpdates: [update] },
        } as unknown as Message);
    }
    const before = store.get().memory;
    const delayed: Message[] = [];
    for (const [i, m] of messages.entries()) {
      const event = { type: "message.created", channelId: m.channelId, messageId: m.id };
      if (i % 2 === 0) {
        const memory = store.get().memory;
        store.apply(event as ChannelEvent);
        expect(store.get().memory).toBe(memory);
        delayed.push(m);
      } else store.apply({ ...event, message: m } as ChannelEvent);
    }
    store.seed(delayed);
    const memory = store.get().memory;
    for (const [id, keys] of live) {
      expect(before[id]?.map((c) => c.key)).toEqual([...keys]);
      const expected = before[id]?.filter(
        (card) =>
          !messages.some(
            (m) =>
              m.channelId === id &&
              m.agentRunId === card.key.split(":")[0] &&
              (m.meta?.memoryUpdates as { itemId: string }[] | undefined)?.[0]?.itemId === card.update.itemId,
          ),
      );
      expect(memory[id]).toEqual(expected);
    }
    store.seed(messages);
    expect(store.get().memory).toBe(memory);
  });
});

test("315439b3c5: an unavailable notice replaces only the named guess and keeps the reason without server prose", () => {
  forAll(tuple(bool, int(1, 8)), ([thread, n]) => {
    const store = createStreamsStore();
    const threadId = thread ? "t" : null;
    store.expect("c", "m", ["a", "b"], threadId ?? "m");
    for (let i = 0; i < n; i++)
      store.unavailable({
        type: "agent.unavailable",
        messageId: "m",
        agentId: "a",
        channelId: "c",
        threadId,
        text: "old text",
        code: "channel.agents_denied",
        params: { i },
      });
    expect(Object.values(store.get().streams.runs).map((r) => r.agentId)).toEqual(["b"]);
    expect(store.get().notices.c).toEqual([
      { key: "m:a", agentId: "a", threadId, messageId: "m", code: "channel.agents_denied", params: { i: n - 1 } },
    ]);
  });
});

test("reconciliation checks the active list a linear number of times, including selected rows", async () => {
  for (const n of [1, 32, 128])
    for (const selected of [false, true])
      for (const missing of [false, true]) {
        const runs: Record<string, LiveRun> = {};
        for (let i = 0; i < n; i++) {
          const runId = `r${i}`;
          runs[runId] = { runId, agentId: "a", channelId: "c", threadId: "t", status: "running" };
        }
        const store = createStreamsStore({ runs, finished: {} });
        let reads = 0;
        const active = Object.values(runs)
          .slice(missing ? 1 : 0)
          .reverse()
          .map((r) => ({
            ...r,
            get runId() {
              reads++;
              return r.runId;
            },
          }));
        const api = { agents: { activeRuns: async () => active } } as unknown as ApiClient;
        expect(await reconcileChannelRuns(api, store, "o", "c", selected ? Object.keys(runs) : undefined)).toBe(
          missing,
        );
        expect(reads).toBeLessThanOrEqual(6 * n);
        expect(Object.keys(store.get().streams.runs)).toEqual(Object.keys(runs).slice(missing ? 1 : 0));
      }
});

test("eb3e3153d6: routing and the POST response commute for every subset of mentioned agents", () => {
  const agents = ["a", "b", "c"];
  for (const thread of [undefined, "root"])
    for (let mask = 0; mask < 8; mask++) {
      const pickedBy = agents.filter((_, i) => mask & (1 << i));
      const referenced = agents.filter((id) => !pickedBy.includes(id));
      const states = [true, false].map((early) => {
        const store = createStreamsStore(undefined, () => 10);
        store.expect("c", "local", agents, thread);
        const route = () =>
          store.apply({
            type: "message.routed",
            channelId: "c",
            messageId: "posted",
            seenBy: agents,
            pickedBy,
            referenced,
            strategy: "mention",
          });
        if (early) route();
        store.retarget("local", "posted");
        if (!early) route();
        const { streams, receipts } = store.get();
        expect(Object.values(streams.runs).map((r) => r.agentId)).toEqual(pickedBy);
        expect(receipts.posted?.referenced).toEqual(referenced);
        expect(receipts.local).toBeUndefined();
        return { streams, agents: receipts.posted?.agents };
      });
      expect(states[0]).toEqual(states[1]);
    }
});

test("acknowledging a message without a guess does not invalidate any subscribed slice", () => {
  for (const size of [0, 1, 100, 1000]) {
    const store = createStreamsStore();
    store.seed(
      Array.from(
        { length: size },
        (_, i) => ({ id: `m${i}`, author: { type: "person", id: "u" }, mentionedAgentIds: ["a"] }) as Message,
      ),
    );
    store.expect("c", "other", ["a"]);
    const before = store.get();
    let calls = 0;
    const stop = store.subscribe(() => calls++);
    store.retarget("absent", "posted");
    expect(calls).toBe(0);
    expect(store.get()).toBe(before);
    stop();
  }
});

test("315439b3c5: a late refusal cannot cancel another message in the same thread", () => {
  for (const mismatch of [{ messageId: "older" }, { channelId: "other" }, { threadId: "other" }, { agentId: "b" }]) {
    const store = createStreamsStore();
    store.expect("c", "m", ["a"], "root");
    const { streams, receipts } = store.get();
    store.unavailable({
      type: "agent.unavailable",
      channelId: "c",
      messageId: "m",
      threadId: "root",
      agentId: "a",
      text: "",
      ...mismatch,
    });
    expect(store.get().streams).toBe(streams);
    expect(store.get().receipts).toBe(receipts);
    expect(store.sweep(Date.now() + 60_000)).toEqual(["c"]);
    expect(store.get().receipts).toEqual({});
  }
});

test("315439b3c5, eb3e3153d6: a refusal and a send acknowledgement commute, including replays", () => {
  for (const threadId of [null, "root"])
    for (const early of [false, true])
      for (const local of [false, true])
        for (const agents of [["a"], ["a", "b"]]) {
          const store = createStreamsStore();
          const refuse = () =>
            store.unavailable({
              type: "agent.unavailable",
              channelId: "c",
              agentId: "a",
              messageId: "posted",
              threadId,
              text: "",
            });
          const finished = store.get().streams.finished;
          if (local) store.expect("c", "local", agents, threadId ?? "local");
          if (early) refuse();
          if (local) store.retarget("local", "posted");
          else store.expect("c", "posted", agents, threadId ?? "posted");
          if (!early) refuse();
          const { streams, receipts } = store.get();
          expect(Object.values(streams.runs).map((r) => r.agentId)).toEqual(agents.slice(1));
          expect(streams.finished).toBe(finished);
          expect(receipts.local).toBeUndefined();
          if (agents.length === 1) expect(receipts).toEqual({});
          else expect(receipts.posted?.agents).toEqual([["b", "picked"]]);
          refuse();
          expect(store.get().streams).toBe(streams);
          expect(store.get().receipts).toBe(receipts);
          expect(store.get().notices.c).toHaveLength(1);
        }
});
