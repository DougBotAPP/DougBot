import { expect, jest, spyOn, test } from "bun:test";
import { matchQuery, type Query, QueryClient, type QueryKey } from "@tanstack/react-query";
import { taskMarks } from "../src/api/issue-cache";
import { invalidate, keys } from "../src/api/keys";
import {
  applyIssueEvent,
  applyUnreadEvent,
  refreshBoardReads,
  refreshRepliedThread,
  threadViews,
  UNREAD_REFRESH_MS,
  UNREAD_SPREAD_MS,
} from "../src/api/queries";
import { LiveQueryClient } from "../src/lib/live-query-client";

test("123d8373b4 5c09859715 2fce357144: each group refreshes only its own lists and dependent badges", () => {
  for (const Client of [QueryClient, LiveQueryClient]) {
    for (let mask = 0; mask < 16; mask++) {
      const qc = new Client();
      const groups = (org: string) =>
        [
          [keys.channels(org), keys.archivedChannels(org)],
          [keys.issues(org), keys.unreadTasks(org)],
          [keys.threads(org), keys.unreadThreads(org), keys.threadInfo(org, "one")],
          [keys.machines(org), keys.devices(org), keys.brainMachines(org)],
        ] as const;
      const local = groups("local");
      const others = [...groups("other").flat(), keys.tabLinkStatus("local"), keys.machineMcps("local", "pc")];
      for (const key of [...local.flat(), ...others]) qc.setQueryData(key, true);
      const selected = local.filter((_, i) => mask & (1 << i));
      const refresh = selected.map(([prefix]) => prefix);
      const order: QueryKey[] = [];
      const unsubscribe = qc.getQueryCache().subscribe((event) => {
        if (event.type === "updated" && event.action.type === "invalidate") order.push(event.query.queryKey);
      });
      try {
        invalidate(qc, ...refresh, ...refresh);
        expect(order).toEqual(selected.flat());
        for (const key of others) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
      } finally {
        unsubscribe();
        qc.clear();
      }
    }
  }
});

test("afb5fd2aa7: refreshing a DM tab or all tabs stays within the requested workspace and scope", () => {
  const ids = ["first", "second"];
  for (const org of ids) {
    const qc = new LiveQueryClient();
    const tabs = ids.flatMap((o) => ids.flatMap((user) => ids.map((dm) => keys.dmTabs(o, user, dm))));
    for (const prefix of [keys.dmTabs(org), ...tabs.filter((k) => k[1] === org)]) {
      for (const key of tabs) qc.setQueryData(key, true);
      invalidate(qc, prefix);
      for (const key of tabs) {
        expect(qc.getQueryState(key)?.isInvalidated).toBe(prefix.every((value, i) => key[i] === value));
      }
    }
    qc.clear();
  }
});

test("3ca505c573 8ab165ea15: one conversation or approval refresh never enumerates the whole workspace", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  for (let i = 0; i < 100; i++) {
    qc.setQueryData(keys.olderPages("o", String(i)), i);
    qc.setQueryData(keys.messages("o", String(i)), i);
    qc.setQueryData(keys.approval("o", String(i)), i);
  }
  let scans = 0;
  const all = cache.getAll.bind(cache);
  cache.getAll = () => {
    scans++;
    return all();
  };
  try {
    invalidate(qc, keys.approvals("o"), keys.messages("o", "1"), keys.olderPages("o", "2"));
    expect(scans).toBe(0);
    for (let i = 0; i < 100; i++) {
      expect(qc.getQueryState(keys.approval("o", String(i)))?.isInvalidated).toBe(true);
      expect(qc.getQueryState(keys.messages("o", String(i)))?.isInvalidated).toBe(i === 1);
      expect(qc.getQueryState(keys.olderPages("o", String(i)))?.isInvalidated).toBe(i === 2);
    }
  } finally {
    qc.clear();
  }
});

test("filtered results keep TanStack's order and identity across removals, partial objects, hash aliases and reentry", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  const rows: QueryKey[] = [];
  for (const org of ["one", "one:two", ""])
    for (const name of ["two:three", "three", "__proto__", ""]) {
      rows.push(
        keys.messages(org, name),
        keys.thread(org, name, "root"),
        keys.whatsappChats(org, name, { q: "x", filter: "unread" }),
        keys.agents(org),
        keys.approvals(org),
      );
    }
  const filters: QueryKey[] = [
    [],
    ["org"],
    ["org", "one", "absent"],
    ["org", "one", "whatsapp", "three", "chats", { filter: "unread" }],
  ];
  for (const row of rows) for (let i = 2; i <= row.length; i++) filters.push(row.slice(0, i));
  const check = () => {
    for (const queryKey of filters) {
      for (const filter of [
        { queryKey },
        { queryKey, exact: true },
        { queryKey, stale: false, type: "inactive" as const, predicate: (q: Query) => q.queryHash.includes("three") },
      ]) {
        const expected = cache.getAll().filter((q) => matchQuery(filter, q));
        const found = cache.findAll(filter);
        expect(found.map((q) => q.queryHash)).toEqual(expected.map((q) => q.queryHash));
        expect(found.every((q, i) => q === expected[i])).toBe(true);
      }
    }
  };
  try {
    for (const row of rows) qc.setQueryData(row, true);
    cache.build(qc, { queryKey: keys.messages("one", "three"), queryKeyHashFn: () => "custom" });
    check();
    for (const row of rows.filter((_, i) => i % 3 === 0)) qc.removeQueries({ queryKey: row });
    check();
    for (const row of rows.toReversed()) qc.setQueryData(row, false);
    check();
    const prefix = keys.approvals("one");
    const replacement = keys.approval("one", "replacement");
    const before = cache.findAll({ queryKey: prefix });
    const snapshot = cache.findAll({
      queryKey: prefix,
      predicate: () => {
        qc.setQueryData(replacement, 1);
        return true;
      },
    });
    expect(snapshot.map((q) => q.queryHash)).toEqual(before.map((q) => q.queryHash));
    check();
    qc.clear();
    check();
  } finally {
    qc.clear();
  }
});

// afb5fd2aa7 426d7d5b2d bfdb5d5ff6 5c09859715. Unread and board events may arrive in the same burst.
test("every client refreshes its own affected lists once per burst, even in the same workspace", () => {
  jest.useFakeTimers();
  const clients = [new QueryClient(), new LiveQueryClient()];
  try {
    for (const n of [1, 2, 17]) {
      const reads = clients.map((qc) => spyOn(qc, "invalidateQueries"));
      for (const qc of clients) {
        for (const id of ["one", "two", "quiet"]) {
          for (const key of [keys.dms, keys.channels, keys.dmTabs, keys.threads, keys.unreadTasks, keys.agenda])
            qc.setQueryData(key(id), []);
          qc.setQueryData(keys.threadInfo(id, "root"), {});
          qc.setQueryData(keys.issueList(id, ""), []);
        }
      }
      for (let i = 0; i < n; i++)
        for (const qc of clients)
          for (const id of ["one", "two"]) {
            for (const dm of [true, false]) {
              const event = { type: "channel.activity", channelId: dm ? "dm" : "channel", dm, threadId: "root" };
              applyUnreadEvent(qc, id, event);
            }
            applyIssueEvent(qc, id, { type: "issue.updated", issue: { id: "task", number: 3, status: "open" } });
          }
      jest.advanceTimersByTime(UNREAD_REFRESH_MS + UNREAD_SPREAD_MS);
      for (const qc of clients)
        for (const id of ["one", "two", "quiet"]) {
          for (const key of [keys.dms, keys.channels, keys.dmTabs, keys.threads, keys.unreadTasks, keys.agenda]) {
            expect(qc.getQueryState(key(id))?.isInvalidated).toBe(id !== "quiet");
          }
          expect(qc.getQueryState(keys.threadInfo(id, "root"))?.isInvalidated).toBe(false);
          expect(qc.getQueryData<unknown[]>(keys.issueList(id, ""))).toHaveLength(id === "quiet" ? 0 : 1);
        }
      for (const log of reads) {
        for (const key of [keys.dms, keys.channels, keys.dmTabs, keys.threads, keys.agenda]) {
          const calls = log.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(key("one")));
          expect(calls).toHaveLength(1);
        }
        log.mockRestore();
      }
    }
  } finally {
    for (const qc of clients) qc.clear();
    jest.runAllTimers();
    jest.useRealTimers();
  }
});

// bfdb5d5ff6 426d7d5b2d. Detail reads requested at once do not cover a later change.
test("mixed board events refresh the union of deferred reads exactly once in any order", () => {
  jest.useFakeTimers();
  const qc = new LiveQueryClient();
  const calls = spyOn(qc, "invalidateQueries");
  const org = "org";
  const issue = { id: "task", number: 3, status: "open" };
  const notice = { type: "notification.upserted", notification: { source: { issueId: issue.id } } };
  const events = {
    local: () => refreshBoardReads(qc, org, true),
    remote: () => applyIssueEvent(qc, org, { type: "issue.updated", issue }),
    notice: () => applyIssueEvent(qc, org, notice),
    legacy: () => applyIssueEvent(qc, org, { type: "issue.created" }),
    audience: () => applyIssueEvent(qc, org, { type: "issue.audience" }),
    queue: () => applyIssueEvent(qc, org, { type: "issue.queue" }),
  };
  const names = Object.keys(events) as (keyof typeof events)[];
  const queries = [
    keys.issue(org, 3),
    keys.issueActivity(org, issue.id),
    keys.issueList(org, ""),
    keys.issueProjects(org),
    keys.unreadTasks(org),
  ].map((queryKey) => qc.getQueryCache().build(qc, { queryKey }));
  const reads = () =>
    queries.map((q) => calls.mock.calls.filter(([f]) => f && f.refetchType !== "none" && matchQuery(f, q)).length);
  try {
    for (const a of names)
      for (const b of names)
        for (const c of names) {
          const burst = [a, b, c];
          calls.mockClear();
          for (const e of burst) events[e]();
          const own = burst.filter((e) => e === "local").length;
          expect(reads()).toEqual([own, own, 0, 0, 0]);
          calls.mockClear();
          jest.advanceTimersByTime(UNREAD_REFRESH_MS + UNREAD_SPREAD_MS);
          const full = burst.some((e) => e === "legacy" || e === "audience" || e === "queue");
          const details = Number(full || burst.includes("remote"));
          const counts = Number(burst.some((e) => e !== "notice"));
          expect({ burst, reads: reads() }).toEqual({ burst, reads: [details, details, Number(full), counts, 1] });
        }
  } finally {
    calls.mockRestore();
    qc.clear();
    jest.runAllTimers();
    jest.useRealTimers();
  }
});

test("cache listeners see each insertion and removal before a synchronous replacement", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  const queryKey = keys.approval("o", "a");
  const observed: string[] = [];
  const off = cache.subscribe(({ type, query }) => {
    if (type !== "added" && type !== "removed") return;
    observed.push(type);
    const matches = cache.findAll({ queryKey });
    expect(matches).toHaveLength(type === "added" ? 1 : 0);
    if (type === "added") expect(matches[0]).toBe(query);
    if (type === "removed") qc.setQueryData(queryKey, 2);
  });
  try {
    qc.setQueryData(queryKey, 1);
    qc.removeQueries({ queryKey });
    expect(observed).toEqual(["added", "removed", "added"]);
    expect(qc.getQueryData(queryKey)).toBe(2);
  } finally {
    off();
    qc.clear();
  }
});

test("thread refreshes match a full scan in insertion order across custom hashes, key types and replacement", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  const prefix = keys.threads("o");
  const data = [
    prefix,
    keys.threadInfo("o", "one"),
    keys.channelThreads("o", "c", "all"),
    keys.threadInfo("o", "2"),
    [...prefix, "one", 2],
    [...prefix, "one", null],
    [...prefix, "one"],
    [...prefix, "one", {}],
    [...prefix, "one", "other", "detail"],
    keys.unreadThreads("o"),
    keys.threadList("o", { type: "all" }),
    keys.threadRange("o", "one"),
    keys.threadInfo("foreign", "one"),
    keys.threadInfo("o", ""),
  ];
  const check = () => {
    for (const mode of [true, false, "read"] as const)
      for (const selected of [[], ["one"], ["", "2", "other"], ["undefined", "null", "[object Object]"]]) {
        const ids = new Set(selected);
        const filter = threadViews("o", ids, mode);
        const oracle = ({ queryKey: k }: Query) =>
          k[3] === "one"
            ? mode
              ? ids.has(String(k[4]))
              : selected.some((id) => id === k[4])
            : k[3] !== "range" || mode !== "read";
        for (const stale of [undefined, true, false]) {
          const matches = cache.getAll().filter((q) => matchQuery({ queryKey: prefix, predicate: oracle, stale }, q));
          expect(cache.findAll({ ...filter, stale }).map((q) => q.queryHash)).toEqual(matches.map((q) => q.queryHash));
        }
      }
    for (const queryKey of [...data, [...prefix, "one"]]) {
      expect(cache.findAll({ queryKey }).map((q) => q.queryHash)).toEqual(
        cache
          .getAll()
          .filter((q) => matchQuery({ queryKey }, q))
          .map((q) => q.queryHash),
      );
    }
  };
  for (const key of data) qc.setQueryData(key, true);
  for (let i = 0; i < 4; i++)
    cache.build(qc, { queryKey: keys.threadInfo("o", "one"), queryKeyHashFn: () => `custom-${i}` });
  check();
  for (const q of cache.getAll().filter((_, i) => i % 3 === 0)) cache.remove(q);
  check();
  for (const key of data.toReversed()) qc.setQueryData(key, true);
  check();
  let once = false;
  const off = cache.subscribe((e) => {
    if (e.type === "removed" && !once) {
      once = true;
      qc.setQueryData(keys.threadInfo("o", "new"), true);
      check();
    }
  });
  try {
    qc.clear();
    check();
  } finally {
    off();
    qc.clear();
  }
});

test("one reply never inspects unrelated thread headers", () => {
  const qc = new LiveQueryClient();
  let reads = 0;
  for (let i = 0; i < 200; i++) {
    const key = new Proxy(keys.threadInfo("o", String(i)), {
      get(target, property, receiver) {
        if (property === "3") reads++;
        return Reflect.get(target, property, receiver);
      },
    });
    qc.setQueryData(key, true);
  }
  qc.setQueryData(keys.unreadThreads("o"), 1);
  reads = 0;
  refreshRepliedThread(qc, "o", "fresh");
  expect(qc.getQueryState(keys.unreadThreads("o"))?.isInvalidated).toBe(true);
  expect(reads).toBe(0);
  qc.clear();
});

test("4e80f2fa90: each task with a reply counts once in the sidebar and every mention contributes", () => {
  for (const size of [0, 1, 7, 23, 24, 25, 250]) {
    const rows = Array.from({ length: size }, (_, i) => ({ issueId: String(i), unread: i % 4, mentions: i % 3 }));
    for (const list of [rows, rows.toReversed(), rows.map((row) => ({ ...row, unread: 0, mentions: 0 }))]) {
      const copy = structuredClone(list);
      const expected = {
        unread: list.filter((t) => t.unread > 0).length,
        mentions: list.reduce((n, t) => n + t.mentions, 0),
      };
      expect(taskMarks(list)).toEqual(expected);
      for (const id of ["missing", "", ...list.map((row) => row.issueId)]) {
        const first = list.find((row) => row.issueId === id);
        expect(taskMarks(list, id)).toEqual({ unread: first?.unread ?? 0, mentions: first?.mentions ?? 0 });
      }
      expect(list).toEqual(copy);
    }
  }
  const first = { issueId: "same", unread: 2, mentions: 1 };
  for (const size of [1, 23, 50]) {
    const list = [first, ...Array.from({ length: size }, () => ({ ...first, unread: 5 }))];
    expect(taskMarks(list, "same")).toEqual({ unread: 2, mentions: 1 });
  }
  expect(taskMarks(undefined)).toEqual({ unread: 0, mentions: 0 });
});

test("thread prefixes preserve TanStack membership and order during removal, replacement and clear", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  const roots = ["", "🍋", "__proto__", "id:one", "a/b"];
  const prefixes = ["", "o"].flatMap((org) =>
    ["c", "c:d"].flatMap((channel) => roots.map((root) => keys.thread(org, channel, root))),
  );
  const check = () => {
    const all = cache.getAll();
    for (const queryKey of prefixes) {
      const filters = { queryKey };
      expect(cache.findAll(filters).map((q) => q.queryHash)).toEqual(
        all.filter((q) => matchQuery(filters, q)).map((q) => q.queryHash),
      );
    }
  };
  let serial = 0;
  for (const queryKey of prefixes) {
    qc.setQueryData(queryKey, serial++);
    for (let i = 0; i < 3; i++) {
      const hash = `copy${serial++}`;
      cache.build(qc, { queryKey, queryKeyHashFn: () => hash });
    }
    qc.setQueryData([...queryKey, "extra"], true);
  }
  check();
  let replaced = false;
  const stop = cache.subscribe((event) => {
    if (event.type !== "removed") return;
    if (!replaced) {
      replaced = true;
      cache.build(qc, { queryKey: event.query.queryKey, queryHash: `replacement${serial++}` });
    }
    check();
  });
  try {
    for (const [i, q] of cache.getAll().entries()) if (i % 3 === 0) cache.remove(q);
    replaced = false;
    qc.clear();
    check();
    expect(cache.getAll()).toHaveLength(1);
  } finally {
    stop();
    qc.clear();
  }
});

test("list filters and company ids never share cache entries", () => {
  for (const id of ["{}", '{"status":"open"}', "list", "__proto__", "🍋"]) {
    const qc = new LiveQueryClient();
    qc.setQueryData(keys.companyRequests(id), ["list"]);
    qc.setQueryData(keys.companyRequest(id), { id });
    expect(qc.getQueryData(keys.companyRequests(id))).toEqual(["list"]);
    qc.removeQueries({ queryKey: keys.companyRequest(id) });
    expect(qc.getQueryData(keys.companyRequests(id))).toEqual(["list"]);
    qc.clear();
  }
});

test("targeting one channel page or mission never inspects its unrelated siblings", () => {
  const qc = new LiveQueryClient();
  const targets = [
    keys.messages("o", "a"),
    keys.thread("o", "a", "one"),
    keys.mission("o", "one"),
    keys.missionPart("o", "one", "files"),
    keys.threadMission("o", "one"),
  ];
  for (const key of targets) qc.setQueryData(key, true);
  let reads = 0;
  for (let i = 0; i < 128; i++) {
    const id = String(i);
    for (const key of [
      keys.thread("o", "a", id),
      keys.thread("o", id, "one"),
      keys.mission("o", id),
      keys.missionPart("o", id, "files"),
      keys.threadMission("o", id),
    ]) {
      qc.setQueryData(
        new Proxy(key, {
          get(obj, k, receiver) {
            if (k === "3") reads++;
            return Reflect.get(obj, k, receiver);
          },
        }),
        true,
      );
    }
  }
  reads = 0;
  try {
    invalidate(qc, ...targets);
    for (const key of targets) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    expect(reads).toBe(0);
  } finally {
    qc.clear();
  }
});

test("channel, mission and WhatsApp partitions agree with TanStack through removal and replacement", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  const ids = ["", "__", ":", "🍋", "a", "a:b", "b:c", "__proto__", "one", "chats", "overview", "thread"];
  const filters: QueryKey[] = [];
  for (const [i, id] of ids.entries()) {
    const alt = ids[(i + 1) % ids.length] ?? "";
    const keysForId = [
      keys.messages("o", id),
      keys.thread("o", id, alt),
      keys.thread("o", alt, id),
      keys.mission("o", id),
      keys.missionPart("o", id, "files"),
      keys.missionPart("o", id, alt),
      keys.whatsappChats("o", id),
      keys.whatsappChats("o", id, { filter: "unread" }),
      keys.whatsappMessages("o", id, alt),
      keys.whatsappChatDetails("o", id, alt),
      keys.whatsappAccountFiles("o", id, "q"),
      keys.threadInfo("o", id),
      ["org", "o", "channel", id, "thread", null],
      ["org", "o", "channel", id, "thread"],
      ["org", "o", "missions", "part", null],
      ["org", "o", "whatsapp", id, "chats", {}],
      ["org", "o", "channel", id, {}],
      ["org", "o", "channel", id, "thread", 5],
    ];
    for (const key of keysForId) {
      qc.setQueryData(key, true);
      for (let j = 3; j <= key.length; j++) filters.push(key.slice(0, j));
    }
    cache.build(qc, { queryKey: keys.thread("o", id, alt), queryKeyHashFn: () => `custom${i}` });
  }
  const verify = () => {
    const all = cache.getAll();
    for (const queryKey of new Map(filters.map((key) => [JSON.stringify(key), key])).values()) {
      const f = { queryKey };
      const actual = cache.findAll(f);
      const expected = all.filter((q) => matchQuery(f, q));
      expect(actual.map((q) => q.queryHash)).toEqual(expected.map((q) => q.queryHash));
    }
  };
  try {
    verify();
    const removed = cache.getAll().filter((_, i) => i % 3 === 0);
    for (const q of removed) cache.remove(q);
    verify();
    for (const q of removed.reverse()) cache.add(q);
    verify();
  } finally {
    qc.clear();
  }
});

// 34ddbf9742. Reconnect refreshes a visible plan even if its change event fell in the gap.
test("every reconnect reads mounted plan limits once and leaves hidden limits stale", async () => {
  const { QueryObserver } = await import("@tanstack/react-query");
  const { catchUpWorkspace, rememberWorkspace } = await import("../src/api/queries");
  for (const Client of [LiveQueryClient, QueryClient])
    for (const boot of ["missing", "failed", "partial"])
      for (const visible of [false, true]) {
        const qc = new Client();
        const api = {
          orgs:
            boot === "missing"
              ? {}
              : {
                  boot: async () => {
                    if (boot === "failed") throw Error("offline");
                    return { parts: {} };
                  },
                },
        };
        rememberWorkspace(qc, api as unknown as Parameters<typeof rememberWorkspace>[1], "o");
        let count = 0;
        const key = keys.limits("o");
        qc.setQueryData(key, 1);
        const observer = new QueryObserver(qc, {
          queryKey: key,
          queryFn: async () => ++count + 1,
          staleTime: Infinity,
        });
        const off = visible ? observer.subscribe(() => {}) : undefined;
        try {
          for (let i = 1; i <= 3; i++) {
            await catchUpWorkspace(qc, true);
            expect(count).toBe(visible ? i : 0);
            expect(qc.getQueryData(key)).toBe(1 + count);
            expect(qc.getQueryState(key)?.isInvalidated).toBe(!visible);
          }
        } finally {
          off?.();
          qc.clear();
        }
      }
});

// 7ec4bd038d. A cached root may stand in for a thread while its own read is in flight.
test("thread placeholders require a visible conversation and a committed top-level root", async () => {
  const { cachedThreadInfo } = await import("../src/api/queries");
  for (const Client of [LiveQueryClient, QueryClient])
    for (const older of [true, false])
      for (const known of [true, false])
        for (const scenario of ["root", "local", "range", "reply", "foreign"]) {
          const qc = new Client();
          const org = scenario === "foreign" ? "other" : "o";
          const message = {
            id: "m",
            body: "  Hello   world  ",
            createdAt: "2026-01-01",
            author: { type: "person", id: "u" },
            channelId: "c",
            meta: scenario === "range" ? { threadStart: { firstMessageId: "f", lastMessageId: "l" } } : {},
            local: scenario === "local",
            threadId: scenario === "reply" ? "parent" : null,
          };
          qc.setQueryData(keys.channels("o"), known ? [{ id: "c", name: "C" }] : []);
          if (older) qc.setQueryData(keys.olderPages(org, "c"), { pages: [message] });
          else qc.setQueryData(keys.messages(org, "c"), [message]);
          try {
            const preview = cachedThreadInfo(qc, "o", "m");
            if (known && scenario === "root")
              expect([preview?.id, preview?.rootText, preview?.channelName]).toEqual(["m", "Hello world", "C"]);
            else expect(preview).toBeUndefined();
          } finally {
            qc.clear();
          }
        }
});
