import { expect, test } from "bun:test";
import { array, forAll, int } from "@dougbot/ui/testing/property";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import type { ChannelEvent, MachineTask } from "../src/api/types";
import { LiveQueryClient } from "../src/lib/live-query-client";
import { cacheChannelEvent } from "../src/realtime/channel-cache";
import { applyUserEvent } from "../src/realtime/user-events";

const apply = (qc: QueryClient, event: object) =>
  cacheChannelEvent(qc, "o", "c", { channelId: "c", threadId: "t", ...event } as ChannelEvent);
const task = (id: string) => ({ id, threadId: "t", missionId: "m", status: "done" }) as MachineTask;

test("mission broadcasts refresh exactly their own thread, list and affected sections, including unknown changes", () => {
  const changes = [
    ["decision", ["files", "decisions"]],
    ["review", ["reviews"]],
    ["plan", ["files", "plan"]],
    ["code", ["dev-changes", "dev-diff"]],
    ["task", ["dev-changes"]],
    ["owner", ["participants"]],
    ["participants", ["participants", "joinRequests"]],
    ["suggestion", []],
    ["closed", null],
    ["done", null],
    ["worktree", null],
    ["constructor", null],
    ["__proto__", null],
  ] as const;
  const parts = [
    "files",
    "decisions",
    "reviews",
    "plan",
    "participants",
    "joinRequests",
    "dev-changes",
    "dev-diff",
    "other",
  ];
  for (const Client of [QueryClient, LiveQueryClient])
    for (const [change, affected] of changes) {
      const qc = new Client();
      const local = [keys.threadMission("o", "t"), keys.mission("o", "m"), keys.missionList("o", "open")];
      const other = [
        keys.threadMission("o", "t2"),
        keys.mission("o", "m2"),
        keys.missionList("other", "open"),
        keys.threadMission("other", "t"),
        keys.missionPart("o", "m2", "files"),
      ];
      const messages = keys.thread("o", "c", "t");
      const tasks = keys.threadTasks("o", "t");
      const sections = parts.map((part) => keys.missionPart("o", "m", part));
      for (const key of [...local, ...other, messages, tasks, ...sections]) qc.setQueryData(key, true);
      apply(qc, { type: "mission.updated", change, missionId: "m", status: "active" });
      for (const key of local) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
      for (const key of other) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
      expect(qc.getQueryState(tasks)?.isInvalidated).toBe(change === "task");
      expect(qc.getQueryState(messages)?.isInvalidated).toBe(["suggestion", "closed", "done"].includes(change));
      for (const key of sections)
        expect(qc.getQueryState(key)?.isInvalidated).toBe(!affected || affected.some((x) => x === key[5]));
      qc.clear();
    }
});

test("one mission change starts one read of the subscribed thread and none of its neighbors", async () => {
  for (const change of ["plan", "suggestion", "done", "unknown"]) {
    const qc = new LiveQueryClient();
    const reads: string[] = [];
    const off = ["t", "neighbor"].map((id) => {
      const queryKey = keys.threadMission("o", id);
      qc.setQueryData(queryKey, "prior");
      return new QueryObserver(qc, {
        queryKey,
        refetchOnMount: false,
        queryFn: async () => {
          reads.push(id);
          return "fresh";
        },
      }).subscribe(() => {});
    });
    try {
      apply(qc, { type: "mission.updated", missionId: "m", change });
      await Promise.all(
        qc
          .getQueryCache()
          .getAll()
          .map((q) => q.promise),
      );
      expect(reads).toEqual(["t"]);
    } finally {
      for (const stop of off) stop();
      qc.clear();
    }
  }
});

test("replayed task updates replace the prior row without disturbing sibling order or opening a missing list", () => {
  forAll(array(int(0, 8), { max: 40 }), (ids) => {
    const qc = new LiveQueryClient();
    const key = keys.threadTasks("o", "t");
    const other = keys.threadTasks("o", "neighbor");
    const before = ids.map((id) => ({ ...task(String(id)), status: "running" }));
    const updated = task("1");
    const event = { type: "machine.task", task: updated };
    apply(qc, event);
    expect(qc.getQueryState(key)).toBeUndefined();
    qc.setQueryData(key, before);
    qc.setQueryData(other, before);
    apply(qc, event);
    apply(qc, event);
    expect(qc.getQueryData(key)).toEqual([updated, ...before.filter((x) => x.id !== "1")]);
    expect(qc.getQueryData(other)).toBe(before);
    qc.clear();
  });
});

test("3240e151a9: a slower snapshot cannot undo a live thread, follow or machine task update", async () => {
  for (const kind of ["title", "follow", "task"])
    for (const loaded of [true, false]) {
      const qc = new LiveQueryClient();
      const queryKey = kind === "task" ? keys.threadTasks("o", "t") : keys.threadInfo("o", "t");
      const old = kind === "task" ? [{ ...task("a"), status: "running" }] : { id: "t", title: "Old", following: false };
      const fresh =
        kind === "task"
          ? [task("a")]
          : { id: "t", title: kind === "title" ? "New" : "Old", following: kind === "follow" };
      const first = Promise.withResolvers<unknown>();
      let reads = 0;
      if (loaded) qc.setQueryData(queryKey, old);
      const observer = new QueryObserver(qc, {
        queryKey,
        queryFn: () => (++reads === 1 ? first.promise : Promise.resolve(fresh)),
      });
      const off = observer.subscribe(() => {});
      try {
        const query = observer.getCurrentQuery();
        const pending = query.promise;
        if (kind === "task") apply(qc, { type: "machine.task", task: task("a") });
        else if (kind === "follow")
          applyUserEvent(qc, "o", { type: "thread.follow", channelId: "c", threadId: "t", following: true });
        else apply(qc, { type: "thread.updated", change: "title", thread: fresh });
        first.resolve(old);
        await pending?.catch(() => {});
        await query.promise?.catch(() => {});
        expect(qc.getQueryData(queryKey)).toEqual(fresh);
      } finally {
        first.resolve(old);
        off();
        qc.clear();
      }
    }
});

test("a delayed task reaching a replaced query never overwrites its successor, even under the same key", async () => {
  for (const kind of ["follow", "task"]) {
    const qc = new LiveQueryClient();
    const cache = qc.getQueryCache();
    const key = kind === "task" ? keys.threadTasks("o", "t") : keys.threadInfo("o", "t");
    const prior = kind === "task" ? [task("a")] : { id: "t", following: false };
    const next = kind === "task" ? [task("replacement")] : { id: "t", following: false, unread: 2 };
    qc.setQueryData(key, prior);
    const first = Promise.withResolvers<unknown>();
    const pending = qc.fetchQuery({ queryKey: key, queryFn: () => first.promise }).catch(() => {});
    let replaced = false;
    const stop = cache.subscribe((event) => {
      if (!replaced && event.type === "updated" && event.query.state.fetchStatus === "idle") {
        replaced = true;
        cache.remove(event.query);
        qc.setQueryData(key, next);
      }
    });
    try {
      if (kind === "task") apply(qc, { type: "machine.task", task: task("z") });
      else applyUserEvent(qc, "o", { type: "thread.follow", threadId: "t", channelId: "c", following: true });
      first.resolve(prior);
      await pending;
      expect(replaced).toBe(true);
      expect(qc.getQueryData(key)).toBe(next);
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
    } finally {
      first.resolve(prior);
      stop();
      qc.clear();
    }
  }
});

test("a follow patches every exact logical header but no child or unrelated custom hash", () => {
  for (const Client of [QueryClient, LiveQueryClient]) {
    const qc = new Client();
    const cache = qc.getQueryCache();
    const key = keys.threadInfo("o", "t");
    const entries = [key, key, [...key, "extra"], keys.threadInfo("other", "t")].map((queryKey, i) => {
      const q = cache.build(qc, { queryKey, queryKeyHashFn: () => `custom${i}` });
      q.setData({ following: false }, { manual: true });
      return q;
    });
    applyUserEvent(qc, "o", { type: "thread.follow", channelId: "c", threadId: "t", following: true });
    expect(entries.map((q) => q.state.data)).toEqual([true, true, false, false].map((following) => ({ following })));
    qc.clear();
  }
});

test("cancelling a read cannot roll back a newer change to the same header", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const kind of ["title", "follow"]) {
      const qc = new Client();
      const key = keys.threadInfo("o", "t");
      const prior = { id: "t", title: "old", following: false, unread: 2 };
      qc.setQueryData(key, prior);
      const first = Promise.withResolvers<unknown>();
      const pending = qc.fetchQuery({ queryKey: key, queryFn: () => first.promise }).catch(() => {});
      let changed = false;
      const stop = qc.getQueryCache().subscribe((event) => {
        if (changed || event.type !== "updated" || event.query.state.fetchStatus !== "idle") return;
        changed = true;
        if (kind === "title")
          apply(qc, { type: "thread.updated", change: "title", thread: { id: "t", title: "latest" } });
        else applyUserEvent(qc, "o", { type: "thread.follow", threadId: "t", channelId: "c", following: true });
      });
      try {
        apply(qc, { type: "thread.updated", change: "title", thread: { id: "t", title: "edited" } });
        first.resolve(prior);
        await pending;
        expect(changed).toBe(true);
        expect(qc.getQueryData(key)).toEqual({
          ...prior,
          title: kind === "title" ? "latest" : "edited",
          following: kind === "follow",
        });
        expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
      } finally {
        first.resolve(prior);
        stop();
        qc.clear();
      }
    }
});
