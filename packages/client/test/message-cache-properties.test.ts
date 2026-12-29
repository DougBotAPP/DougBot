import { expect, test } from "bun:test";
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ApiClient } from "../src/api/client";
import { fastMessagesQuery } from "../src/api/core-queries";
import { keys } from "../src/api/keys";
import { outbox } from "../src/api/outbox";
import {
  cacheMessage,
  cacheMessageWork,
  cachePinned,
  cardsInto,
  catchUpChannel,
  flushOutbox,
  messagesQuery,
  postMessageMutation,
  refreshWorkAnchor,
  repliedThread,
  threadMessagesQuery,
  withNewer,
} from "../src/api/queries";
import type { Message, MessageCards, WorkView } from "../src/api/types";
import { firstUnreadId, unreadThreadRootId } from "../src/lib/chat-look";
import { LiveQueryClient } from "../src/lib/live-query-client";
import { upsertMessage } from "../src/lib/message-order";
import { AGENT_ONLY_NOTICES } from "../src/lib/notices";
import { buildTimeline, lastPostedId } from "../src/lib/timeline";

const message = (id: string, over: Partial<Message> = {}): Message => ({
  id,
  channelId: "c",
  threadId: null,
  author: { type: "person", id: "u" },
  body: id,
  mentionedAgentIds: [],
  agentRunId: null,
  createdAt: "2026-10-16T04:20:00.000Z",
  ...over,
});
const channel = keys.messages("o", "c");
const thread = keys.thread("o", "c", "root");
function open(qc: QueryClient, queryKey: readonly string[], initial: Message[]) {
  qc.setQueryData(queryKey, initial);
  return new QueryObserver(qc, { queryKey, queryFn: async () => initial, staleTime: Infinity }).subscribe(() => {});
}
const apiFor = (read: (threadId?: string) => Promise<Message[]>) =>
  ({
    chat: { messages: (_org: string, _channel: string, options: { threadId?: string }) => read(options.threadId) },
  }) as unknown as ApiClient;

// 426d7d5b2d, eb966d89fd, feca8275f7, bba6057f31
test("each open list gets its missing root independently and preserves newer live copies", async () => {
  const root = message("root"),
    live = { ...root, body: "edited" };
  for (const here of [true, false])
    for (const there of [true, false])
      for (const reverse of [true, false]) {
        const qc = new QueryClient();
        const rootLists = [() => open(qc, channel, here ? [live] : []), () => open(qc, thread, there ? [live] : [])];
        const off = (reverse ? rootLists.reverse() : rootLists).map((start) => start());
        const reply = message("s", { threadId: "root" });
        const api = apiFor(async (id) => (id ? [root, reply, reply] : [root, root]));
        await catchUpChannel(api, qc, "o", "c");
        expect(qc.getQueryData(channel)).toEqual([here ? live : root]);
        expect(qc.getQueryData(thread)).toEqual([there ? live : root, reply]);
        for (const stop of off) stop();
        qc.clear();
      }
});

// 3ca3d134e0, 4483beeb60, 1b9c14eec3
test("a missed page replaces only its own optimistic copies and publishes once per changed list", async () => {
  for (const size of [1, 20, 90])
    for (const inThread of [true, false]) {
      const qc = new QueryClient();
      const root = message("root");
      const posted = Array.from({ length: size }, (_, i) =>
        message(`s${i}`, { threadId: inThread ? "root" : null, clientId: `k${i}` }),
      );
      const locals = posted.map((m) => ({ ...m, id: `local-${m.clientId}`, local: "pending" as const }));
      const pending = message("local-x", { clientId: "x", local: "pending" });
      const off = [open(qc, channel, [root, ...locals, pending]), open(qc, thread, [root])];
      const counts = new Map<string, number>();
      const stop = qc.getQueryCache().subscribe((e) => {
        if (e.type === "updated" && e.action.type === "success")
          counts.set(e.query.queryHash, (counts.get(e.query.queryHash) ?? 0) + 1);
      });
      const api = apiFor(async (id) => [root, ...(!!id === inThread ? posted : [])]);
      for (let i = 0; i < 2; i++) await catchUpChannel(api, qc, "o", "c");
      const ordered = posted.toSorted((a, b) => a.id.localeCompare(b.id));
      expect(qc.getQueryData(channel)).toEqual([root, ...(inThread ? [] : ordered), pending]);
      expect(qc.getQueryData(thread)).toEqual([root, ...(inThread ? ordered : [])]);
      expect([...counts.values()]).toEqual(inThread ? [1, 1] : [1]);
      stop();
      for (const cancel of off) cancel();
      qc.clear();
    }
});

test("a response after removal cannot populate a replacement cache", async () => {
  for (const replace of [false, true]) {
    const qc = new QueryClient();
    const off = open(qc, channel, [message("original")]);
    const api = apiFor(async () => {
      off();
      qc.clear();
      if (replace) qc.setQueryData(channel, [message("current")]);
      return [message("stale")];
    });
    expect(await catchUpChannel(api, qc, "o", "c")).toEqual([]);
    expect(qc.getQueryData(channel)).toEqual(replace ? [message("current")] : undefined);
    qc.clear();
  }
});

// 3c88622be0, b015b62521
test("pins only touch message lists, live replies can start with an older-page root", async () => {
  const qc = new QueryClient();
  const root = message("root");
  const unrelated = ["org", "o", "channel", "c", "members"];
  qc.setQueryData(unrelated, [{ id: "root" }]);
  qc.setQueryData(keys.olderPages("o", "c"), { pages: [root], done: true });
  const reply = message("s", { threadId: "root" });
  const reading = qc.fetchQuery({ queryKey: thread, queryFn: async () => [root, reply] });
  cacheMessage(qc, "o", reply);
  for (const pinned of [true, false]) {
    cachePinned(qc, "o", "c", "root", pinned);
    expect(qc.getQueryData(thread)).toEqual([{ ...root, pinned }, reply]);
    expect(qc.getQueryData(unrelated)).toEqual([{ id: "root" }]);
  }
  await reading;
  qc.clear();
});

test("overlapping pages and repeated edits leave one latest copy of the updated id", () => {
  for (const amount of [2, 3, 10])
    for (const reverse of [false, true]) {
      const copy = message("a"),
        edited = { ...copy, body: "last" };
      const before = [...Array.from({ length: amount }, () => copy), message("b")];
      if (reverse) before.reverse();
      expect(upsertMessage(before, edited)).toEqual([edited, message("b")]);
      expect(withNewer(before, [copy, edited])).toEqual([edited, message("b")]);
    }
});

// 1b9c14eec3, 695847aab1, 6b59e5611a
test("restoring a queue drops invalid entries and duplicates, with one publication per conversation", () => {
  for (const size of [1, 8, 90]) {
    const qc = new QueryClient();
    qc.setQueryData(keys.me, { user: { id: "u" } });
    const entries = Array.from({ length: size }, (_, i) => ({
      orgId: "o",
      message: message(`local-${i}`, { clientId: String(i), local: "failed" }),
    }));
    const saved = JSON.stringify([
      null,
      { orgId: "o", message: message("bad", { clientId: "" }) },
      ...entries,
      ...entries.toReversed(),
    ]);
    const off = outbox.keep(qc, { read: () => saved, write: () => {} });
    try {
      const first = message("posted", { clientId: "0" });
      qc.setQueryData(channel, [first]);
      let writes = 0;
      qc.getQueryCache().subscribe((e) => {
        if (e.type === "updated") writes++;
      });
      outbox.show(qc);
      outbox.show(qc);
      expect(outbox.of("o")).toEqual(entries.map((row) => row.message));
      const list = qc.getQueryData<Message[]>(channel) ?? [];
      expect(list.filter((m) => m.clientId === "0")).toEqual([first]);
      expect(list.length).toBe(size);
      expect(writes).toBe(size === 1 ? 0 : 1);
    } finally {
      qc.clear();
      off();
    }
  }
});

test("an account change during an outbox send stops the batch and leaves the new account's cache alone", async () => {
  for (const fail of [true, false])
    for (const clear of [true, false]) {
      const qc = new QueryClient();
      qc.setQueryData(keys.me, { user: { id: "u" } });
      const stop = outbox.keep(qc, { read: () => null, write: () => {} });
      try {
        for (const clientId of ["one", "two"]) outbox.add("o", message(`local-${clientId}`, { clientId }));
        const calls: string[] = [];
        const api = {
          chat: {
            post: async (_o: string, _c: string, { clientId }: { clientId: string }) => {
              calls.push(clientId);
              if (clear) qc.clear();
              qc.setQueryData(keys.me, { user: { id: "other" } });
              qc.setQueryData(channel, []);
              if (fail) throw new Error("refused");
              return message("stale", { clientId });
            },
          },
        } as unknown as ApiClient;
        const refused: unknown[] = [];
        await flushOutbox(api, qc, "o", (error) => refused.push(error));
        expect(calls).toEqual(["one"]);
        expect(refused).toEqual([]);
        expect(qc.getQueryData(channel)).toEqual([]);
      } finally {
        qc.clear();
        stop();
      }
    }
});

test("inline cards belong to the original page even if the same channel is opened again", async () => {
  for (const replace of [false, true])
    for (const target of ["channel", "fast", "thread", "catchup"]) {
      const qc = new QueryClient();
      const key = target === "thread" ? thread : channel;
      const off = open(qc, key, [message("original")]);
      const poll = { id: "p", closesAt: message("m").createdAt, closedAt: null, people: 1, votes: [] };
      const api = {
        chat: {
          messages: async (_o: string, _c: string, { onCards }: { onCards: (cards: MessageCards) => void }) => {
            if (replace) {
              off();
              qc.clear();
              qc.setQueryData(key, [message("current")]);
            }
            onCards({ artifacts: [], polls: [poll], choices: [], blocks: [] });
            return [];
          },
        },
      } as unknown as ApiClient;
      if (target === "catchup") await catchUpChannel(api, qc, "o", "c");
      else if (target === "thread")
        await qc.prefetchQuery({ ...threadMessagesQuery(api, "o", "c", "root"), staleTime: 0 });
      else
        await qc.prefetchQuery({
          ...(target === "fast" ? fastMessagesQuery : messagesQuery)(api, "o", "c"),
          staleTime: 0,
        });
      expect(qc.getQueryData(keys.poll("o", "p"))).toEqual(replace ? undefined : poll);
      if (!replace) off();
      qc.clear();
    }
});

// d6ceebb855
test("a live completion or continuation wins over a late page or run lookup, including older pages", async () => {
  const work = {
    id: "w",
    channelId: "c",
    runId: "first",
    anchorMessageId: "root",
    status: "live",
    state: "working",
    startedAt: message("root").createdAt,
  } as WorkView;
  const anchor = message("root", { author: { type: "agent", id: "a" }, longWork: work });
  for (const endpoint of ["anchor", "run", "reconnect", "channel", "thread", "fast"])
    for (const continued of [true, false]) {
      const qc = new QueryClient();
      const key = endpoint === "thread" ? thread : channel;
      const off = open(qc, key, [anchor]);
      const older = keys.olderPages("o", "c");
      qc.setQueryData(older, { pages: [anchor], done: true });
      const latest: WorkView = continued ? { ...work, runId: "second" } : { ...work, status: "canceled", state: null };
      const update = () => cacheMessageWork(qc, "o", "c", latest);
      const api = {
        chat: {
          messages: async () => {
            if (endpoint === "run") return [anchor];
            update();
            return [{ ...anchor, longWork: { ...work, status: "done", state: null } }];
          },
        },
        agents: {
          run: async () => {
            update();
            return { run: { status: "done" } };
          },
        },
      } as unknown as ApiClient;
      if (endpoint === "anchor" || endpoint === "run") expect(await refreshWorkAnchor(api, qc, "o", work)).toBe(false);
      else if (endpoint === "reconnect") await catchUpChannel(api, qc, "o", "c");
      else if (endpoint === "thread")
        await qc.fetchQuery({ ...threadMessagesQuery(api, "o", "c", "root"), staleTime: 0 });
      else
        await qc.fetchQuery({
          ...(endpoint === "fast" ? fastMessagesQuery : messagesQuery)(api, "o", "c"),
          staleTime: 0,
        });
      const expected = [{ ...anchor, longWork: latest }];
      expect(qc.getQueryData(key)).toEqual(expected);
      expect(qc.getQueryData(older)).toEqual({ pages: expected, done: true });
      off();
      qc.clear();
    }
});

// 24b2c81a59. The server claims a client id per person in an organization.
test("someone else's send cannot consume my pending message even with the same client id", async () => {
  for (const path of ["live", "reconnect", "full"])
    for (const same of [true, false]) {
      const qc = new QueryClient();
      const local = message("local-x", { clientId: "x", local: "pending" });
      const echo = message("posted", { clientId: "x", author: { type: "person", id: same ? "u" : "v" } });
      const off = open(qc, channel, [local]);
      const api = apiFor(async () => [echo]);
      if (path === "live") cacheMessage(qc, "o", echo);
      else if (path === "reconnect") await catchUpChannel(api, qc, "o", "c");
      else await qc.fetchQuery({ ...messagesQuery(api, "o", "c"), staleTime: 0 });
      expect(qc.getQueryData(channel)).toEqual(same ? [echo] : [echo, local]);
      off();
      qc.clear();
    }
});

// 6b59e5611a, c50881058f
test("an older send cannot write to the next session's cache, outbox, or composer", async () => {
  for (const fail of [true, false])
    for (const sameUser of [true, false])
      for (const when of ["before", "during"]) {
        const qc = new QueryClient();
        qc.setQueryData(keys.me, { user: { id: "u" } });
        const clientId = "previous";
        const calls: string[] = [];
        const change = () => {
          qc.clear();
          qc.setQueryData(keys.me, { user: { id: sameUser ? "u" : "v" } });
          qc.setQueryData(channel, []);
        };
        const api = {
          chat: {
            post: async () => {
              calls.push("post");
              if (when === "during") change();
              if (fail) throw new TypeError("Failed to fetch");
              return message("old", { clientId });
            },
          },
        } as unknown as ApiClient;
        const observer = new MutationObserver(
          qc,
          postMessageMutation(api, qc, "o", "c", {
            me: { id: "u" },
            onFailed: () => calls.push("failed"),
            onSent: () => calls.push("sent"),
          }),
        );
        try {
          if (when === "before") change();
          await observer.mutate({ clientId, body: "old" }).catch(() => {});
          expect(calls).toEqual(when === "before" ? [] : ["post"]);
          expect(qc.getQueryData(channel)).toEqual([]);
          expect(outbox.has(clientId)).toBe(false);
        } finally {
          outbox.remove(clientId);
          qc.clear();
        }
      }
});

// 695847aab1
test("a legacy queue can be shown twice even when local row ids and timestamps are missing", () => {
  for (const value of [undefined, null, "", 42]) {
    const qc = new QueryClient();
    qc.setQueryData(keys.me, { user: { id: "u" } });
    qc.setQueryData(channel, []);
    const rows = ["a", "b"].map((clientId) => ({
      orgId: "o",
      message: { ...message("row", { clientId }), id: value, createdAt: value },
    }));
    const off = outbox.keep(qc, { read: () => JSON.stringify(rows), write: () => {} });
    try {
      outbox.show(qc);
      outbox.show(qc);
      const visible = qc.getQueryData<Message[]>(channel) ?? [];
      expect(visible.map((m) => m.id)).toEqual(["local-a", "local-b"]);
      expect(visible.every((m) => Number.isFinite(Date.parse(m.createdAt)))).toBe(true);
    } finally {
      qc.clear();
      off();
    }
  }
});

// 0a47930cd2, 1b9c14eec3
test("switching servers keeps queued sends in the originating file even with identical user and workspace ids", async () => {
  for (const overlap of [false, true]) {
    const [a, b] = [new QueryClient(), new QueryClient()] as const;
    for (const qc of [a, b]) {
      qc.setQueryData(keys.me, { user: { id: "u" } });
      qc.setQueryData(channel, []);
    }
    const store = () => {
      let raw = "[]";
      return {
        read: () => raw,
        write: (value: string) => {
          raw = value;
        },
      };
    };
    const first = store(),
      second = store();
    const leave = outbox.keep(a, first);
    outbox.add("o", message("local-x", { clientId: "x" }));
    if (!overlap) leave();
    const stop = outbox.keep(b, second);
    try {
      expect(second.read()).toBe("[]");
      outbox.add("o", message("local-y", { clientId: "y" }));
      if (overlap) a.clear();
      expect(outbox.of("o").map((m) => m.clientId)).toEqual(["y"]);
      outbox.show(a);
      expect(a.getQueryData(channel) ?? []).toEqual([]);
      const posts: string[] = [];
      const api = {
        chat: {
          post: async () => {
            posts.push("sent");
            return message("server");
          },
        },
      } as unknown as ApiClient;
      await flushOutbox(api, a, "o");
      expect(posts).toEqual([]);
      expect(outbox.of("o").map((m) => m.clientId)).toEqual(["y"]);
      expect(JSON.parse(first.read())[0].message.clientId).toBe("x");
    } finally {
      leave();
      stop();
      a.clear();
      b.clear();
    }
  }
});

test("426d7d5b2d eb966d89fd: a catch-up refreshes each affected header, list and task board once", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const size of [0, 1, 3, 17])
      for (const tasks of [false, true]) {
        const qc = new Client();
        const ids = Array.from({ length: size }, (_, i) => String(i));
        const off = ids.map((id) => open(qc, keys.thread("o", "c", id), [message(id)]));
        const calls: string[] = [];
        const watch = (key: readonly unknown[], name: string, data = {}) => {
          qc.setQueryData(key, data);
          off.push(
            new QueryObserver(qc, {
              queryKey: key,
              queryFn: async () => {
                calls.push(name);
                return data;
              },
              staleTime: Infinity,
            }).subscribe(() => {}),
          );
        };
        try {
          watch(keys.threads("o"), "all");
          watch(keys.unreadThreads("o"), "unread");
          watch(keys.threadInfo("o", "other"), "other");
          watch(keys.threadList("other", {}), "foreign");
          watch(keys.issues("o"), "issues");
          for (const id of ids) watch(keys.threadInfo("o", id), id, { channelKind: tasks ? "task" : "channel" });
          const api = apiFor(async (id) => [
            message(String(id)),
            message(`reply-${id}`, { threadId: id }),
            message(`more-${id}`, { threadId: id }),
          ]);
          await catchUpChannel(api, qc, "o", "c");
          await Promise.all(
            qc
              .getQueryCache()
              .getAll()
              .map((q) => q.promise),
          );
          expect(calls.sort()).toEqual((size ? ["all", "unread", ...ids, ...(tasks ? ["issues"] : [])] : []).sort());
          calls.length = 0;
          await catchUpChannel(api, qc, "o", "c");
          expect(calls).toEqual([]);
        } finally {
          for (const stop of off) stop();
          qc.clear();
        }
      }
});

test("b48981a3bb: open the latest unread thread only when the main conversation has no new message", () => {
  const at = (hours: number) => new Date(hours * 3600000).toISOString();
  const reply = (hour: number) => ({
    author: { type: "person" as const, id: hour < 0 ? "me" : "other" },
    createdAt: at(Math.abs(hour)),
    excerpt: "",
  });
  const choices = [null, -3, 0, 1, 2, 3];
  for (const a of choices)
    for (const b of choices)
      for (const main of choices)
        for (const mark of [0, 1, 2]) {
          const threads = [a, b].map((h, i) => ({ id: String(i), lastMessage: h === null ? null : reply(h) }));
          const messages = main === null ? [] : [message("main", reply(main))];
          const latest = Math.max(a ?? 0, b ?? 0);
          const expected = (main ?? 0) > mark || latest <= mark ? null : a === latest ? "0" : "1";
          expect(unreadThreadRootId(messages, threads, at(mark), "me")).toBe(expected);
        }
});

// 426d7d5b2d, bba6057f31. A live reply belongs to each loaded copy of this exact thread.
test("live and reconnect deliveries update custom-hash copies without inventing a default list", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const path of ["live", "catchup"])
      for (const standard of [true, false]) {
        const qc = new Client();
        const cache = qc.getQueryCache();
        const root = message("root"),
          reply = message("reply", { threadId: "root", createdAt: "2026-10-16T04:20:01.000Z" });
        const watchers = [...(standard ? [""] : []), "one", "two"].map(
          (hash) =>
            new QueryObserver(qc, {
              queryKey: thread,
              initialData: [root],
              staleTime: Infinity,
              queryFn: async () => [root],
              ...(hash ? { queryKeyHashFn: () => hash } : {}),
            }),
        );
        const adjacent = [
          keys.thread("other", "c", "root"),
          keys.thread("o", "d", "root"),
          keys.thread("o", "c", "other"),
        ];
        const off = watchers.map((o) => o.subscribe(() => {}));
        try {
          for (const key of adjacent) qc.setQueryData(key, [root]);
          const before = cache.getAll().length;
          if (path === "live") cacheMessage(qc, "o", reply);
          else
            await catchUpChannel(
              apiFor(async () => [root, reply]),
              qc,
              "o",
              "c",
            );
          for (const observer of watchers) expect(observer.getCurrentResult().data).toEqual([root, reply]);
          for (const key of adjacent) expect(qc.getQueryData(key)).toEqual([root]);
          expect(cache.getAll()).toHaveLength(before);
        } finally {
          for (const stop of off) stop();
          qc.clear();
        }
      }
});

test("an in-place reset retires the original catch-up and its cards even if the same page reopens", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const key of [channel, thread]) {
      const qc = new Client();
      const off = open(qc, key, [message("first")]);
      const poll = { id: "p", closesAt: message("m").createdAt, closedAt: null, people: 1, votes: [] };
      const api = {
        chat: {
          messages: async (_org: string, _channel: string, { onCards }: { onCards: (cards: MessageCards) => void }) => {
            qc.getQueryCache().find({ queryKey: key })?.reset();
            qc.setQueryData(key, [message("new")]);
            onCards({ artifacts: [], polls: [poll], choices: [], blocks: [] });
            return [message("stale")];
          },
        },
      } as unknown as ApiClient;
      try {
        expect(await catchUpChannel(api, qc, "o", "c")).toEqual([]);
        expect(qc.getQueryData(key)).toEqual([message("new")]);
        expect(qc.getQueryData(keys.poll("o", "p"))).toBeUndefined();
      } finally {
        off();
        qc.clear();
      }
    }
});

test("a reply to an unopened thread never scans unrelated queries or refetches another root", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  for (let i = 0; i < 200; i++) qc.setQueryData(keys.thread("o", "c", String(i)), [message(String(i))]);
  let scans = 0;
  let inspected = 0;
  for (const q of cache.getAll()) {
    const key = q.queryKey;
    Object.defineProperty(q, "queryKey", {
      get() {
        inspected++;
        return key;
      },
    });
  }
  const getAll = cache.getAll.bind(cache);
  cache.getAll = () => {
    scans++;
    return getAll();
  };
  try {
    for (const id of ["root", "__proto__", "id:one", "🍋"]) {
      cacheMessage(qc, "o", message("r", { threadId: id }));
      expect(qc.getQueryData(keys.thread("o", "c", id))).toBeUndefined();
    }
    expect(scans).toBe(0);
    expect(inspected).toBe(0);
  } finally {
    qc.clear();
  }
});

test("a synchronous page reset during delivery retires the rest of the response", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const cards of [false, true]) {
      const qc = new Client();
      const off = [open(qc, channel, []), open(qc, thread, [])];
      const cache = qc.getQueryCache();
      const first = cache.find({ queryKey: channel });
      const second = cache.find({ queryKey: thread });
      const poll = (id: string) => ({ id, closesAt: message("m").createdAt, closedAt: null, people: 1, votes: [] });
      const api = {
        chat: {
          messages: async (
            _o: string,
            _c: string,
            { threadId, onCards }: { threadId?: string; onCards: (cards: MessageCards) => void },
          ) => {
            if (cards && threadId)
              onCards({ artifacts: [], polls: [poll("first"), poll("second")], choices: [], blocks: [] });
            return [message("stale", { threadId: threadId ?? null })];
          },
        },
      } as unknown as ApiClient;
      off.push(
        cache.subscribe((event) => {
          if (
            event.type === "updated" &&
            event.action.type === "success" &&
            (cards ? event.query.queryKey.at(-1) === "first" : event.query === first)
          ) {
            second?.reset();
            qc.setQueryData(thread, [message("fresh")]);
          }
        }),
      );
      try {
        await catchUpChannel(api, qc, "o", "c");
        if (cards) expect(qc.getQueryData(keys.poll("o", "first"))).toEqual(poll("first"));
        expect(qc.getQueryData(keys.poll("o", "second"))).toBeUndefined();
        expect(qc.getQueryData(thread)).toEqual([message("fresh")]);
      } finally {
        for (const stop of off) stop();
        qc.clear();
      }
    }
});

test("a custom hash alias cannot authorize stale card delivery for a different query", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const standard of [false, true]) {
      const qc = new Client();
      const cache = qc.getQueryCache();
      cache.build(qc, { queryKey: keys.thread("other", "c", "root"), queryKeyHashFn: () => "other" });
      if (standard) qc.setQueryData([...thread], []);
      const key = [...thread];
      const query = cache.build(qc, { queryKey: key, queryKeyHashFn: () => "custom" });
      try {
        const write = cardsInto(qc, "o", key);
        expect(write.current()).toBe(true);
        query.reset();
        expect(write.current()).toBe(false);
        const second = cardsInto(qc, "o", key);
        cache.remove(query);
        expect(second.current()).toBe(false);
        expect(cardsInto(qc, "o", keys.thread("o", "c", "missing")).current()).toBe(false);
      } finally {
        qc.clear();
      }
    }
});

test("late replies preserve every displaced message by reference across all conversation readers", async () => {
  for (const mode of ["thread", "fast", "normal"]) {
    const qc = new LiveQueryClient();
    const threadId = mode === "thread" ? "root" : null;
    const page = Array.from({ length: 60 }, (_, i) => message(String(i).padStart(3, "0"), { threadId }));
    const api = apiFor(async () => page);
    try {
      if (threadId) await qc.fetchQuery(threadMessagesQuery(api, "o", "c", threadId));
      else await qc.fetchQuery((mode === "fast" ? fastMessagesQuery : messagesQuery)(api, "o", "c"));
      const key = threadId ? thread : channel;
      const before = qc.getQueryData<Message[]>(key) ?? [];
      cacheMessage(qc, "o", message("017a", { threadId }));
      const after = qc.getQueryData<Message[]>(key) ?? [];
      expect(after).toHaveLength(61);
      for (const [i, row] of before.entries()) expect(after[i < 18 ? i : i + 1]).toBe(row);
      const copy = structuredClone(after[18] as Message);
      cacheMessage(qc, "o", copy);
      expect(qc.getQueryData(key)).toBe(after);
      expect(upsertMessage(after, copy)[18]).toBe(copy);
      qc.setQueryData(key, structuredClone(after));
      expect(qc.getQueryData(key)).toBe(after);
    } finally {
      qc.clear();
    }
  }
});

test("refetching mixed edits preserves only unchanged rows and never mutates the previous page", async () => {
  const page = Array.from({ length: 8 }, (_, i) => message(String(i), { meta: { nested: [i] } }));
  const qc = new LiveQueryClient();
  try {
    await qc.fetchQuery(
      messagesQuery(
        apiFor(async () => page),
        "o",
        "c",
      ),
    );
    for (let mask = 0; mask < 256; mask++) {
      const before = qc.getQueryData<Message[]>(channel) ?? [];
      const next = structuredClone(before);
      for (const [i, row] of next.entries()) if (mask & (1 << i)) row.body += "!";
      const result = qc.setQueryData<Message[]>(channel, next);
      expect(result === before).toBe(mask === 0);
      for (const [i, row] of before.entries()) {
        expect(result?.[i] === row).toBe(!(mask & (1 << i)));
        expect(result?.[i]?.meta).toBe(row.meta);
        expect(result?.[i]?.body).toBe(row.body + (mask & (1 << i) ? "!" : ""));
      }
    }
  } finally {
    qc.clear();
  }
});

test("append and exact replay on a warm page never reread the entire history", async () => {
  for (const withClient of [false, true]) {
    const qc = new LiveQueryClient();
    let reads = 0;
    const page = Array.from({ length: 300 }, (_, i) => ({
      ...message(String(i).padStart(3, "0")),
      get createdAt() {
        reads++;
        return "2026-10-16T04:20:00.000Z";
      },
    }));
    try {
      await qc.fetchQuery(
        messagesQuery(
          apiFor(async () => page),
          "o",
          "c",
        ),
      );
      const last = message("x");
      cacheMessage(qc, "o", last);
      reads = 0;
      for (let i = 0; i < 30; i++) {
        const next = message(`y${String(i).padStart(2, "0")}`, withClient ? { clientId: String(i) } : {});
        cacheMessage(qc, "o", next);
        cacheMessage(qc, "o", next);
      }
      expect(reads).toBe(0);
      expect(qc.getQueryData(channel)).toHaveLength(331);
    } finally {
      qc.clear();
    }
  }
});

test("insertion from a retained snapshot is independent of every later branch", () => {
  const stamps = [".003Z", ".003001Z", ".003000Z", ".009Z", "Z"];
  const msg = (i: number, j: number) =>
    message(String(i % 13), {
      body: String(j),
      createdAt: `2026-10-16T04:20:00${stamps[j % 5]}`,
      ...(j % 4 === 0 ? { local: "pending" as const } : {}),
    });
  const reference = (rows: Message[], m: Message) =>
    [...rows.filter((x) => x.id !== m.id), m].sort((a, b) => {
      const at = (s: string) => Number((s.split(".")[1] ?? "").replace("Z", "").padEnd(6, "0"));
      return (
        Number(a.local === "pending") - Number(b.local === "pending") ||
        at(a.createdAt) - at(b.createdAt) ||
        a.id.localeCompare(b.id)
      );
    });
  const histories: Message[][] = [[msg(0, 7), msg(1, 8), msg(0, 4), msg(3, 3)]];
  for (let i = 0; i < 200; i++) {
    const parent = histories[i % 7 === 0 ? Math.floor(i / 2) : i] as Message[];
    const before = parent.slice();
    const next = msg(i, i);
    const updated = upsertMessage(parent, next);
    expect(updated).toEqual(reference(before, next));
    expect(parent).toEqual(before);
    expect(upsertMessage(updated, next)).toEqual(updated);
    histories.push(updated);
  }
});

// 26830159f6, b64dad14b6, ec6c236492. Invisible lines cannot open days or supply an implicit quote.
test("hidden notices neither open a day nor reappear as context on a distant reply", () => {
  for (const kind of [...AGENT_ONLY_NOTICES, "follow_up", "routine", "ordinary"])
    for (const reverse of [false, true]) {
      const root = message("root", {
        createdAt: "2026-10-11T12:00:00Z",
        meta:
          kind === "routine"
            ? { routine: { id: "r" } }
            : kind === "ordinary"
              ? {}
              : { notice: { kind, text: "event" } },
      });
      const list = [root, message("other"), message("reply", { threadId: root.id })];
      const timeline = buildTimeline(reverse ? list.reverse() : list, [], []);
      const visible = kind === "ordinary";
      expect(timeline.filter((item) => item.kind === "day")).toHaveLength(visible ? 2 : 1);
      const reply = timeline.find((item) => item.kind === "message" && item.message.id === "reply");
      expect(reply?.kind === "message" && reply.context?.messageId).toBe(visible ? "root" : undefined);
    }
});

// aa649b3386. Repeated renders consult the same immutable page, including empty and entirely local snapshots.
test("reading a receipt twice examines each snapshot only once", () => {
  for (const local of [false, true]) {
    let reads = 0;
    const list = Array.from({ length: 500 }, (_, i) => ({
      get id() {
        reads++;
        return `${local ? "local-" : ""}${String(499 - i).padStart(3, "0")}`;
      },
    }));
    expect(lastPostedId(list)).toBe(local ? undefined : "499");
    const once = reads;
    for (let i = 0; i < 20; i++) expect(lastPostedId(list)).toBe(local ? undefined : "499");
    expect(reads).toBe(once);
    expect(lastPostedId([...list, { id: "999" }])).toBe("999");
  }
});

// e1cfe9ce01, efeb4fc6df, b48981a3bb. Quiet lines must not take the place of unread replies.
test("every quiet notice and silent work leaves the first unread row, thread fallback and activity intact", () => {
  const quiet = [
    ...AGENT_ONLY_NOTICES,
    "run_stopped",
    "run_retried",
    "follow_up",
    "wake_skipped",
    "context_compaction_ineffective",
    "context_compaction_stopped",
    "provider_retrying",
  ];
  const other = message("visible");
  const threads = [{ id: "thread", lastMessage: { author: other.author, createdAt: other.createdAt, excerpt: "" } }];
  for (const meta of [
    ...quiet.map((kind) => ({ notice: { kind, text: "event" } })),
    { longWork: { silent: true } },
    { mediaAfter: "reply" },
  ]) {
    const ignored = message("ignored", { meta });
    expect(firstUnreadId([ignored, other], null, "me")).toBe(other.id);
    expect(unreadThreadRootId([ignored], threads, null, "me")).toBe("thread");
    expect(
      repliedThread({
        type: "message.created",
        messageId: ignored.id,
        channelId: "c",
        message: { ...ignored, threadId: "thread" },
      }),
    ).toBeNull();
  }
});
