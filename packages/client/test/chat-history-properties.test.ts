import { expect, jest, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ApiClient } from "../src/api/client";
import { keys } from "../src/api/keys";
import {
  applyReactions,
  applyUnreadEvent,
  cacheAgentProposal,
  cachedThreadInfo,
  cacheMessageActions,
  cacheMessageComment,
  cacheMessageMeta,
  cachePinned,
  cacheReceipts,
  catchUpChannel,
  catchUpWorkspace,
  hasCachedActiveWork,
  keptLive,
  messagesQuery,
  messagesServed,
  type OlderPages,
  olderPageWriter,
  openConversation,
  openConversationIds,
} from "../src/api/queries";
import type { AgentProposalDecision, Message, WorkView } from "../src/api/types";
import { LiveQueryClient } from "../src/lib/live-query-client";
import { setMyReaction } from "../src/lib/reactions";

const msg = (id: string, channelId = "c") =>
  ({
    id,
    channelId,
    threadId: null,
    author: { type: "person", id: "u" },
    createdAt: "2026-01-01T00:00:00.000Z",
    body: id,
    meta: { actionCard: { title: id }, extra: true },
  }) as unknown as Message;
const messages = keys.messages("o", "c");
const thread = keys.thread("o", "c", "x");
const older = keys.olderPages("o", "c");
const fake = (read: (options: { after?: string }) => Message[]) =>
  ({
    chat: { messages: async (_o: string, _c: string, opts: { after?: string }) => read(opts) },
  }) as unknown as ApiClient;

test("d848f19d57: a small decision keeps the draft on every copy including carried and older pages", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const count of [1, 2, 100]) {
      const qc = new Client();
      const rows = [msg("y"), ...Array.from({ length: count }, () => msg("x"))];
      const other = keys.olderPages("p", "c");
      for (const key of [messages, thread]) qc.setQueryData(key, rows);
      for (const key of [older, other]) qc.setQueryData(key, { pages: rows, done: true });
      const decision = {
        state: "created",
        agentId: "a",
        decidedByUserId: "d",
        decidedAt: "now",
      } as AgentProposalDecision;
      cacheAgentProposal(qc, "o", { channelId: "c", messageId: "x" }, decision);
      const expected = rows.map((m) =>
        m.id === "x" ? { ...m, meta: { extra: true, actionCard: { title: m.id, ...decision } } } : m,
      );
      for (const key of [messages, thread]) expect(qc.getQueryData(key)).toEqual(expected);
      expect(qc.getQueryData(older)).toEqual({ pages: expected, done: true });
      expect(qc.getQueryData(other)).toEqual({ pages: rows, done: true });
      qc.clear();
    }
});

test("a pin, comment, action, receipt or card patch reaches all visible history and leaves unrelated queries untouched", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const done of [false, true])
      for (const mask of [1, 2, 3, 4, 5, 6, 7]) {
        const qc = new Client();
        const receipts = { seenBy: ["a"], pickedBy: [], handled: [] };
        const target = msg("x"),
          other = msg("z");
        const rows = [target, other, target];
        const neighbor = keys.olderPages("o", "different");
        if (mask & 1) qc.setQueryData(messages, rows);
        if (mask & 2) qc.setQueryData(thread, rows);
        if (mask & 4) qc.setQueryData(older, { pages: rows, done });
        qc.setQueryData(neighbor, { pages: rows, done });
        cachePinned(qc, "o", "c", "x", true);
        cacheMessageActions(qc, "o", "c", "x", []);
        cacheMessageComment(qc, "o", "c", "x", { state: "done" });
        cacheReceipts(qc, "o", "c", [{ ...target, receipts }]);
        cacheMessageMeta(qc, "o", "c", "x", (meta) => ({ field: meta.extra }));
        const changed = {
          ...target,
          pinned: true,
          actions: [],
          receipts,
          meta: { ...target.meta, comment: { state: "done" }, field: true },
        };
        const expected = [changed, other, changed];
        expect(qc.getQueryData(messages)).toEqual(mask & 1 ? expected : undefined);
        expect(qc.getQueryData(thread)).toEqual(mask & 2 ? expected : undefined);
        expect(qc.getQueryData(older)).toEqual(mask & 4 ? { pages: expected, done } : undefined);
        expect(qc.getQueryData(neighbor)).toEqual({ pages: rows, done });
        qc.clear();
      }
});

test("baf9b4d769: a disk snapshot replacing a served conversation always needs a full read", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const closed of [true, false])
      for (const clear of [true, false]) {
        const qc = new Client();
        const reads: (string | undefined)[] = [];
        const api = fake((opts) => {
          reads.push(opts.after);
          return [msg("whole")];
        });
        let stop = openConversation(qc, "o", "c");
        const ask = () => qc.fetchQuery({ ...messagesQuery(api, "o", "c"), staleTime: 0 });
        await ask();
        expect(messagesServed(qc, "o", "c")).toBe(true);
        expect(keptLive(qc, "o", "c")).toBe(true);
        if (closed) stop();
        if (clear) qc.clear();
        else qc.removeQueries({ queryKey: messages });
        qc.setQueryData(messages, [msg("partial")]);
        if (closed) stop = openConversation(qc, "o", "c");
        expect(messagesServed(qc, "o", "c")).toBe(false);
        expect(keptLive(qc, "o", "c")).toBe(false);
        await ask();
        expect(reads).toEqual([undefined, undefined]);
        stop();
        qc.clear();
      }
});

test("workspace and channel pairs are independent even across delimiters and repeated releases", () => {
  jest.useFakeTimers();
  try {
    for (const reverse of [true, false]) {
      const qc = new LiveQueryClient();
      const a = keys.messages("x", "y:z"),
        b = keys.messages("x:y", "z");
      for (const key of [a, b]) qc.setQueryData(key, []);
      const stop = openConversation(qc, "x", "y:z");
      const event = { type: "channel.activity", channelId: "z", dm: false };
      applyUnreadEvent(qc, "x:y", event);
      expect(qc.getQueryState(b)?.isInvalidated).toBe(true);
      expect(qc.getQueryState(a)?.isInvalidated).toBe(false);
      const close = openConversation(qc, "x:y", "z");
      expect(openConversationIds(qc, "x:y")).toEqual(["z"]);
      expect(openConversationIds(qc, "x")).toEqual(["y:z"]);
      const [first, last] = reverse ? ([close, stop] as const) : ([stop, close] as const);
      first();
      first();
      expect(openConversationIds(qc, "x")).toEqual(reverse ? ["y:z"] : []);
      expect(openConversationIds(qc, "x:y")).toEqual(reverse ? [] : ["z"]);
      last();
      qc.clear();
    }
  } finally {
    jest.useRealTimers();
  }
});

test("6b7191aa9d, b20c9d178d: subscription catch-up only adds missing items in the correct conversation", async () => {
  for (const count of [0, 1, 7, 90])
    for (const inThread of [true, false]) {
      const qc = new LiveQueryClient();
      const source = inThread ? thread : messages;
      const kept = { ...msg("x"), body: "local update" };
      const extra = Array.from({ length: count }, (_, i) => ({ ...msg(`y${i}`), threadId: inThread ? "x" : null }));
      qc.setQueryData(source, [kept]);
      const stop = new QueryObserver(qc, { queryKey: source, staleTime: Infinity, queryFn: async () => [] }).subscribe(
        () => {},
      );
      const api = fake(() => [msg("x"), ...extra, ...extra]);
      for (let n = 0; n < 2; n++) await catchUpChannel(api, qc, "o", "c");
      expect(qc.getQueryData(source)).toEqual([kept, ...extra.toSorted((a, b) => a.id.localeCompare(b.id))]);
      expect(qc.getQueryData(inThread ? messages : thread)).toBeUndefined();
      stop();
      qc.clear();
    }
});

test("a whole read started before a reconnect cannot authorize incremental reads across the gap", async () => {
  const qc = new QueryClient();
  const close = openConversation(qc, "o", "c");
  const api = fake(() => [msg("x")]);
  const pending = qc.fetchQuery(messagesQuery(api, "o", "c"));
  await catchUpWorkspace(qc, true);
  await pending;
  expect(keptLive(qc, "o", "c")).toBe(false);
  close();
  qc.clear();
});

test("background work follows the latest copy in cache order through replacement, completion and removal", () => {
  const qc = new LiveQueryClient();
  const anchor = (status: string) => ({
    ...msg("x"),
    longWork: { channelId: "c", status, state: status === "live" ? "working" : null } as WorkView,
  });
  for (const size of [0, 5, 5000])
    for (const old of ["done", "live"])
      for (const recent of ["done", "live"]) {
        qc.clear();
        qc.setQueryData(older, {
          pages: [...Array.from({ length: size }, () => msg("y")), anchor(old)],
          done: false,
        } satisfies OlderPages);
        for (let n = 0; n < 3; n++) expect(hasCachedActiveWork(qc, "o", "c")).toBe(old === "live");
        qc.setQueryData(messages, [anchor(recent)]);
        expect(hasCachedActiveWork(qc, "o", "c")).toBe(recent === "live");
        qc.removeQueries({ queryKey: messages });
        expect(hasCachedActiveWork(qc, "o", "c")).toBe(old === "live");
      }
  qc.clear();
});

test("920333e55f: optimistic reactions, echoes and rollback preserve other reactors and animate only new votes", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const source of [older, messages, thread])
      for (const reaction of ["+1", "-1"]) {
        const qc = new Client();
        const key = keys.reactions("o", "x");
        const before = [{ reaction, userIds: ["u"], agentIds: ["a"], count: 2 }];
        const rows = [{ ...msg("x"), reactions: before }];
        qc.setQueryData(keys.roster("o", "c"), [{ id: "x" }]);
        qc.setQueryData(keys.messages("p", "c"), [msg("x")]);
        qc.setQueryData(source, source === older ? { pages: rows, done: true } : rows);
        const effects: string[] = [];
        const apply = (next: typeof before) =>
          applyReactions(qc, "o", "x", next, (id, kind) => effects.push(id + kind));
        apply(before);
        expect(effects).toEqual([]);
        const next = setMyReaction(before, reaction, "me", true);
        expect(next).toEqual([{ reaction, userIds: ["u", "me"], agentIds: ["a"], count: 3 }]);
        for (const value of [next, next, before])
          applyReactions(qc, "o", "x", value, (id, kind) => effects.push(id + kind));
        expect(effects).toEqual([reaction === "+1" ? "xup" : "xdown"]);
        expect(qc.getQueryData(key)).toEqual(before);
        applyReactions(qc, "o", "x", next);
        expect(qc.getQueryData(key)).toEqual(next);
        expect(qc.getQueryData(keys.reactions("p", "x"))).toBeUndefined();
        qc.clear();
      }
});

test("thread roots follow insertion order through replacement, eviction and nested clear without scanning unrelated queries", async () => {
  for (const firstOlder of [true, false]) {
    const qc = new LiveQueryClient();
    const cache = qc.getQueryCache();
    const channels = keys.channels("o");
    const seed = () => qc.setQueryData(channels, [{ id: "c", name: "C" }]);
    seed();
    const put = (old: boolean, body: string) => {
      const rows = [...Array.from({ length: 50 }, () => msg("ignored")), { ...msg("x"), body }];
      if (old) qc.setQueryData(older, { pages: rows, done: false });
      else qc.setQueryData(messages, rows);
    };
    put(firstOlder, "one");
    put(!firstOlder, "two");
    const root = () => cachedThreadInfo(qc, "o", "x")?.rootText;
    const all = cache.getAll.bind(cache);
    let scans = 0;
    cache.getAll = () => {
      scans++;
      return all();
    };
    for (let i = 0; i < 4; i++) expect(root()).toBe("one");
    put(firstOlder, "changed");
    expect(root()).toBe("changed");
    qc.removeQueries({ queryKey: firstOlder ? older : messages });
    put(firstOlder, "three");
    expect(root()).toBe("two");
    await qc.fetchQuery(
      messagesQuery(
        fake(() => []),
        "o",
        "other",
      ),
    );
    expect(scans).toBe(0);
    const off = cache.subscribe(({ type }) => {
      if (type !== "removed") return;
      off();
      cache.clear();
      seed();
      put(true, "restored");
      expect(root()).toBe("restored");
    });
    qc.clear();
    expect(root()).toBe("restored");
    qc.clear();
    expect(root()).toBeUndefined();
  }
});

test("a pin updates each custom-hash thread once without creating a default query or touching unrelated rows", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const count of [1, 31, 32, 1000]) {
      const qc = new Client();
      const rows = Array.from({ length: count }, (_, i) => msg(String(i)));
      const observer = new QueryObserver(qc, {
        queryKey: thread,
        queryKeyHashFn: () => "custom",
        initialData: rows,
        enabled: false,
      });
      const q = observer.getCurrentQuery();
      for (let n = 0; n < 3; n++) cachePinned(qc, "o", "c", "absent", true);
      expect(q.state.data).toBe(rows);
      for (let n = 0; n < 3; n++) cachePinned(qc, "o", "c", "0", true);
      expect(q.state.data).toEqual([{ ...msg("0"), pinned: true }, ...rows.slice(1)]);
      expect(q.state.dataUpdateCount).toBe(1);
      expect(qc.getQueryData(thread)).toBeUndefined();
      qc.clear();
    }
});

test("an account reset retires even an in-flight read when the query object survives", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const pending of [true, false])
      for (const closed of [true, false]) {
        const qc = new Client();
        let close = openConversation(qc, "o", "c");
        const read = () =>
          qc.fetchQuery({
            ...messagesQuery(
              fake(() => [msg("x")]),
              "o",
              "c",
            ),
            staleTime: 0,
          });
        await read();
        if (closed) close();
        const previous = pending ? read().catch(() => undefined) : undefined;
        await qc.resetQueries({ queryKey: ["org"] });
        await previous;
        qc.setQueryData(messages, [msg("partial")]);
        if (closed) close = openConversation(qc, "o", "c");
        expect(messagesServed(qc, "o", "c")).toBe(false);
        expect(keptLive(qc, "o", "c")).toBe(false);
        await read();
        expect(keptLive(qc, "o", "c")).toBe(true);
        close();
        qc.clear();
      }
});

test("the first cached match never hides duplicate, local or thread copies from a later lookup", () => {
  const qc = new LiveQueryClient();
  qc.setQueryData(keys.channels("o"), [{ id: "c", name: "C" }]);
  for (let pattern = 0; pattern < 256; pattern++) {
    const rows = Array.from({ length: 4 }, (_, i) => {
      const kind = (pattern >> (i * 2)) & 3;
      return {
        ...msg(kind === 0 ? "y" : "x"),
        body: String(i),
        ...(kind === 1 ? { threadId: "reply" } : kind === 2 ? { local: true } : {}),
      } as Message;
    });
    let expected = rows;
    qc.setQueryData(messages, rows);
    for (const id of ["x", "z", "y", "x"]) {
      const root = rows.find((m) => m.id === id && !m.threadId && !m.local);
      expect(cachedThreadInfo(qc, "o", id)?.rootText).toBe(root?.body);
      cachePinned(qc, "o", "c", id, true);
      expected = expected.map((m) => (m.id === id ? { ...m, pinned: true } : m));
      expect(qc.getQueryData(messages)).toEqual(expected);
    }
  }
  qc.clear();
});

test("scroll and carried pages arriving in either order share one chronological copy per id and preserve completion", () => {
  const row = (id: string) => ({ ...msg(id), createdAt: new Date(1.7e12 + Number(id) * 1000).toISOString() });
  for (const Client of [QueryClient, LiveQueryClient])
    for (const reverse of [false, true])
      for (const done of [false, true]) {
        const qc = new Client();
        qc.setQueryData(messages, [row("8"), row("9")]);
        const carry = olderPageWriter(qc, "o", "c");
        const scroll = olderPageWriter(qc, "o", "c", done ? 6 : 5);
        const send = () => scroll(["3", "4", "5", "5", "6"].map(row));
        const restore = () => carry(["7", "2", "4", "8", "9", "1"].map(row));
        for (const read of reverse ? [send, restore] : [restore, send]) expect(read()).toBe(true);
        expect(qc.getQueryData(older)).toEqual({ pages: ["1", "2", "3", "4", "5", "6", "7"].map(row), done });
        expect(qc.getQueryData(messages)).toEqual(["8", "9"].map(row));
        qc.clear();
      }
});

test("an older page requested before reset or eviction never restores the old account", async () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const mode of ["clear", "remove", "reset"])
      for (const limit of [undefined, 100]) {
        const qc = new Client();
        qc.setQueryData(messages, [msg("old")]);
        const write = olderPageWriter(qc, "o", "c", limit);
        if (mode === "clear") qc.clear();
        else if (mode === "remove") qc.removeQueries({ queryKey: messages });
        else await qc.resetQueries({ queryKey: ["org"] });
        qc.setQueryData(messages, [msg("next")]);
        expect(write([{ ...msg("late"), createdAt: "2024-01-01T00:00:00.000Z" }])).toBe(false);
        expect(qc.getQueryData(older)).toBeUndefined();
        qc.clear();
      }
});

test("refreshing older history removes overlaps with the latest page and replaces duplicate cached rows once", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const limit of [undefined, 3]) {
      const qc = new Client();
      const last = { ...msg("last"), createdAt: "2026-03-01T10:00:00.001001Z" };
      const first = { ...msg("first"), createdAt: "2026-03-01T10:00:00.001Z" };
      const update = { ...first, body: "edited" };
      qc.setQueryData(messages, [last]);
      qc.setQueryData(older, { pages: [first, first, last], done: true });
      expect(olderPageWriter(qc, "o", "c", limit)([update, last])).toBe(true);
      expect(qc.getQueryData(older)).toEqual({ pages: [update], done: true });
      qc.clear();
    }
});

test("a late carry or scroll refreshes text while preserving work that changed during the read", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const limit of [undefined, 3])
      for (const status of ["done", "live"]) {
        const qc = new Client();
        const old = { ...msg("x"), createdAt: "2025-01-01T00:00:00Z" };
        const fresh = { ...old, longWork: { channelId: "c", status } as WorkView };
        qc.setQueryData(messages, [msg("last")]);
        qc.setQueryData(older, { pages: [old], done: true });
        const write = olderPageWriter(qc, "o", "c", limit);
        qc.setQueryData(older, { pages: [fresh], done: true });
        expect(write([{ ...old, body: "edited" }])).toBe(true);
        expect(qc.getQueryData(older)).toEqual({ pages: [{ ...fresh, body: "edited" }], done: true });
        qc.clear();
      }
});
