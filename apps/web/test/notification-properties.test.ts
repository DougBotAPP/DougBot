import { expect, test } from "bun:test";
import {
  type ApiClient,
  ApiError,
  ApiProvider,
  type AppNotification,
  applyNotificationEvent,
  applyNotificationRemovals,
  applyUserEvent,
  cacheNotification,
  dropNotification,
  keys,
  type NotificationCount,
  type NotificationFilter,
  useNotificationAction,
} from "@dougbot/client";
import { LiveQueryClient } from "@dougbot/client/lib/live-query-client";
import {
  allItems,
  askersOf,
  type DayGroup,
  inboxSections,
  isExpandable,
  matchesFilter,
  type NotificationPages,
  opensOnComputer,
  openTarget,
  quickReply,
  runFailedGroupOf,
  sortWaiting,
} from "@dougbot/client/lib/notifications";
import { array, bool, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { notification } from "./fakes/notifications";

const filters = ["all", "mentions", "reactions", "waiting", "unread", "done"] as const;
const key = (f: NotificationFilter) => keys.notificationList("o", f);
const badge = keys.notificationCount("o");
const stamp = "2026-01-02T00:00:00.000Z";
function sample(size: number) {
  return Array.from({ length: size }, (_, i) =>
    notification({
      id: String(size - i).padStart(3, "0"),
      kind: i % 2 ? "reaction" : "agent_reply",
      waiting: i < size / 4,
      updatedAt: new Date(Date.parse(stamp) - 1000 * i).toISOString(),
    }),
  );
}
// Independent model of the SQL predicates for these generated inboxes.
function listed(rows: AppNotification[], filter: NotificationFilter) {
  return rows.filter((n) =>
    filter === "done"
      ? !!n.doneAt
      : !n.doneAt &&
        (filter === "all" ||
          (filter === "mentions" && ["mention", "dm", "agent_reply", "agent_question"].includes(n.kind)) ||
          (filter === "waiting" && n.waiting) ||
          (filter === "unread" && !n.readAt) ||
          (filter === "reactions" && n.kind === "reaction")),
  );
}
function totals(rows: AppNotification[]) {
  const count = (filter: NotificationFilter) => listed(rows, filter).length;
  return {
    all: count("all"),
    mentions: count("mentions"),
    waiting: count("waiting"),
    unread: count("unread"),
    reactions: count("reactions"),
  };
}
function load(qc: QueryClient, rows: AppNotification[], size: number, skip?: NotificationFilter) {
  const counts = totals(rows);
  for (const f of filters) {
    if (skip === f) continue;
    const items = listed(rows, f);
    const pages = Array.from({ length: Math.max(1, Math.ceil(items.length / size)) }, (_, i) => ({
      items: items.slice(i * size, (i + 1) * size),
      counts,
      nextCursor: (i + 1) * size >= items.length ? null : String(i + 1),
    }));
    qc.setQueryData(key(f), { pages, pageParams: pages.map((_, i) => String(i)) });
  }
  qc.setQueryData(badge, { unread: counts.unread, waiting: counts.waiting });
}
function check(qc: QueryClient, rows: AppNotification[], skip?: NotificationFilter) {
  const counts = totals(rows);
  for (const f of filters) {
    if (skip === f) continue;
    const data = qc.getQueryData<NotificationPages>(key(f));
    expect(data?.pages[0]?.counts).toEqual(counts);
    expect(allItems(data).map((n) => n.id)).toEqual(listed(rows, f).map((n) => n.id));
  }
  expect(qc.getQueryData(badge)).toEqual({ unread: counts.unread, waiting: counts.waiting });
}
function action(qc: QueryClient, notifications: Partial<ApiClient["notifications"]>) {
  let send!: ReturnType<typeof useNotificationAction>["mutateAsync"];
  function Probe() {
    send = useNotificationAction("o").mutateAsync;
    return null;
  }
  renderToStaticMarkup(
    h(QueryClientProvider, { client: qc }, h(ApiProvider, { client: { notifications } as ApiClient }, h(Probe))),
  );
  return send;
}

// b712f908f7, 9297f14440
test("an agent's answer enters mentions, while obsolete and ring-only events never enter any filter", () => {
  for (const kind of ["agent_reply", "whatsapp_message", "connector_tool_changed"] as const) {
    const n = notification({ id: "a", kind: kind as AppNotification["kind"] });
    const qc = new QueryClient();
    load(qc, [], 2);
    applyNotificationEvent(qc, "o", { type: "notification.upserted", notification: n });
    expect(matchesFilter(n, "mentions")).toBe(kind === "agent_reply");
    check(qc, kind === "agent_reply" ? [n] : []);
    qc.clear();
  }
});

test("edits never lift an older row over a newer page or lose the SQL id tie break", () => {
  for (const size of [1, 2, 4, 8]) {
    const rows = sample(8).map((n) => ({ ...n, updatedAt: stamp }));
    for (const item of rows) {
      const qc = new QueryClient();
      load(qc, rows, size);
      cacheNotification(qc, "o", { ...item, readAt: stamp });
      check(
        qc,
        rows.map((n) => (n === item ? { ...n, readAt: stamp } : n)),
      );
      qc.clear();
    }
  }
});

// 742762315a, 57abd3b966
test("bulk actions update each loaded filter and the badge once, including rows known only in other filters", async () => {
  for (const type of ["readAll", "doneAll"] as const)
    for (const filter of filters)
      for (const missing of [undefined, filter]) {
        const qc = new QueryClient(),
          rows = sample(20);
        load(qc, rows, 3, missing);
        const writes = new Map<string, number>();
        qc.getQueryCache().subscribe((e) => {
          if (e.type === "updated" && e.action.type === "success")
            writes.set(e.query.queryHash, (writes.get(e.query.queryHash) ?? 0) + 1);
        });
        const affected = filter === "done" ? [] : listed(rows, filter).filter((n) => type === "readAll" || !n.waiting);
        const result = async () => ({ ids: affected.map((n) => n.id) });
        await action(qc, { readAll: result, doneAll: result })({ type, filter });
        check(
          qc,
          rows.map((n) => (affected.includes(n) ? { ...n, [type === "readAll" ? "readAt" : "doneAt"]: stamp } : n)),
          missing,
        );
        expect([...writes.values()].every((n) => n === 1)).toBe(true);
        qc.clear();
      }
});

// 742762315a
test("undo sends each id once, ignoring a deleted row without losing successful siblings", async () => {
  for (const type of ["undoneMany", "unreadMany"] as const)
    for (const status of [404, 410]) {
      const rows = sample(8).map((n) => ({ ...n, [type === "undoneMany" ? "doneAt" : "readAt"]: stamp }));
      const qc = new QueryClient();
      load(qc, rows, 2);
      const calls: string[] = [];
      const restore = async (_o: string, id: string) => {
        calls.push(id);
        if (id === "001") throw new ApiError(status, "not_found", "gone");
        return { ...(rows.find((n) => n.id === id) as AppNotification), doneAt: null, readAt: null };
      };
      const ids = rows.map((n) => n.id);
      const result = await action(qc, { done: restore, read: restore })({ type, ids: [...ids, ...ids] });
      expect(calls).toEqual(ids);
      expect(result.ids).toEqual(ids.slice(0, -1));
      check(qc, sample(8).slice(0, -1));
      qc.clear();
    }
});

test("a refusal restores the affected rows without erasing a live arrival or reviving a cleared cache", async () => {
  for (const clear of [false, true])
    for (const type of ["readAll", "doneAll"] as const) {
      const qc = new QueryClient(),
        rows = sample(4);
      load(qc, rows, 2);
      const fresh = notification({ id: "latest", kind: "reaction", waiting: true, updatedAt: "2026-03-01T10:00:00Z" });
      const refuse = async () => {
        if (clear) {
          qc.clear();
          load(qc, [], 2);
        }
        cacheNotification(qc, "o", fresh);
        throw new Error("offline");
      };
      await expect(action(qc, { readAll: refuse, doneAll: refuse })({ type, filter: "all" })).rejects.toThrow(
        "offline",
      );
      check(qc, [fresh, ...(clear ? [] : rows)]);
      qc.clear();
    }
});

test("neither a late answer nor a refusal can replace a live edit, revive a removed row or cross a sign-in", async () => {
  for (const live of ["edit", "remove", "reset"])
    for (const success of [true, false]) {
      const qc = new QueryClient();
      const item = notification({ id: "a", kind: "reaction", updatedAt: stamp });
      const fresh = { ...item, updatedAt: "2026-03-01T10:00:00.000Z", waiting: true };
      load(qc, [item], 1);
      const read = async () => {
        if (live === "reset") {
          qc.clear();
          load(qc, [], 1);
        } else if (live === "edit") cacheNotification(qc, "o", fresh);
        else applyNotificationEvent(qc, "o", { type: "notification.removed", id: item.id });
        if (!success) throw new Error("offline");
        return { ...item, readAt: stamp };
      };
      const pending = action(qc, { read })({ type: "read", item, read: true });
      if (success) await pending;
      else await expect(pending).rejects.toThrow("offline");
      check(qc, live === "edit" ? [fresh] : []);
      qc.clear();
    }
});

// 5566d98f5c, 742762315a
test("undo accepts the server's read state, restores refused items and discards gone ones", async () => {
  for (const type of ["undoneMany", "unreadMany"] as const) {
    const qc = new QueryClient();
    const rows = sample(8).map((n) => ({ ...n, [type === "undoneMany" ? "doneAt" : "readAt"]: stamp }));
    load(qc, rows, 2);
    const restore = async (_org: string, id: string) => {
      if (id === "001") throw new ApiError(410, "not_found", "gone");
      if (id === "002") throw new Error("refused");
      return {
        ...(rows.find((n) => n.id === id) as AppNotification),
        doneAt: null,
        readAt: id === "003" ? stamp : null,
      };
    };
    const { ids } = await action(qc, { done: restore, read: restore })({ type, ids: rows.map((n) => n.id) });
    expect(ids).toEqual(rows.slice(0, -2).map((n) => n.id));
    check(
      qc,
      rows
        .slice(0, -1)
        .map((n) => (n.id === "002" ? n : { ...n, doneAt: null, readAt: n.id === "003" ? stamp : null })),
    );
    qc.clear();
  }
});

// 210bc7ad1f, a9be2672f1, 70e6c3c581
test("DM threads and alerts open at their message, a browser request with no conversation opens on the computer", () => {
  for (const type of ["agent", "user"] as const)
    for (const messageId of ["m1", "m2"])
      for (const threadId of ["r1", "r2"]) {
        const actors = [{ type, id: "actor" }];
        const source = { dmId: "dm", messageId, threadId, routineId: "routine" };
        for (const kind of ["dm", "agent_reply", "thread_reply", "routine_alert", "browser_handoff"] as const) {
          const n = notification({ id: "n", kind, source, actors });
          expect(openTarget(n)).toEqual({
            to: "/org/$orgId/threads/$threadId",
            params: { threadId },
            search: { m: messageId },
          });
          expect(opensOnComputer(n)).toBeNull();
        }
        for (const agentId of ["agent-id", undefined]) {
          const help = notification({ id: "n", kind: "browser_handoff", source: agentId ? { agentId } : {}, actors });
          expect(opensOnComputer(help)).toBe(agentId ?? (type === "agent" ? "actor" : null));
          expect(openTarget(help)).toBeNull();
        }
        const alert = notification({ id: messageId, kind: "routine_alert", source: { routineId: threadId } });
        expect(openTarget(alert)).toEqual({ to: "/org/$orgId/notifications", search: { open: messageId } });
      }
});

// 97e5fcdc69
test("deletion disables each kind of actionable reply and hides its suggestions", () => {
  for (const kind of [
    "agent_question",
    "issue_comment",
    "dm",
    "mention",
    "agent_reply",
    "thread_reply",
    "task_reminder",
    "routine_alert",
    "issue_assigned",
    "reaction",
  ] as const)
    for (const missing of [true, false]) {
      const n = notification({
        id: "n",
        kind,
        source: missing ? {} : { questionId: "q", issueId: "i", channelId: "c", agentId: "a" },
        latest: { suggestions: ["yes", "no"] },
      });
      const works = !missing && kind !== "reaction";
      expect(quickReply(n, false).target !== null).toBe(works);
      expect(quickReply(n, true)).toEqual({ target: null, suggestions: [], readOnly: works });
    }
});

// b46d146983, 3690b032bf
test("merging a join request preserves the first names in order and leaves approvals ahead of requests", () => {
  for (let total = 1; total <= 12; total++)
    for (let shown = 0; shown <= total; shown++) {
      const names = Array.from({ length: shown }, (_, i) => `person-${i}`);
      const request = notification({
        id: "j",
        kind: "join_request",
        count: total,
        waiting: true,
        latest: { names, title: "last" },
      });
      expect(askersOf(request)).toEqual({ names: shown ? names : ["last"], total });
      const approval = notification({ id: "a", kind: "approval", waiting: true, updatedAt: stamp });
      for (const list of [
        [approval, request],
        [request, approval],
      ])
        expect(sortWaiting(list)).toEqual([approval, request]);
    }
});

// cdbcb2c20a, e5385950aa
test("a shared failure counts distinct agents independently of repeated runs and the summary counter", () => {
  for (let mask = 0; mask < 3 ** 4; mask++) {
    const failures = Array.from({ length: 4 }, (_, i) => ({
      key: String(i),
      agentId: String(Math.floor(mask / 3 ** i) % 3),
      messageId: "m",
      channelId: "c",
    }));
    const distinct = new Set(failures.map((f) => f.agentId)).size;
    for (const count of [1, 4, 8]) {
      const n = notification({ id: "n", kind: "run_failed", count, latest: { failures } });
      expect(runFailedGroupOf(n)?.agents ?? 1).toBe(distinct);
      expect(isExpandable(n)).toBe(distinct > 1);
    }
  }
});

// 092710daeb. Tabs may have been fetched on opposite sides of another device's "Concluir".
test("a removal drops every active copy and only an explicit drop erases the completed copy", () => {
  for (const firstDone of [false, true])
    for (const size of [1, 3, 7])
      for (const i of [0, 4, 8]) {
        const qc = new QueryClient();
        const rows = sample(9);
        const item = rows[i] as AppNotification;
        const done = { ...item, doneAt: stamp };
        const seedDone = () =>
          qc.setQueryData(key("done"), {
            pages: [{ items: [done], counts: totals(rows), nextCursor: null }],
            pageParams: [null],
          });
        if (firstDone) seedDone();
        load(qc, rows, size, "done");
        if (!firstDone) seedDone();
        const remove = { type: "notification.removed", id: item.id } as const;
        applyNotificationEvent(qc, "o", remove);
        applyNotificationEvent(qc, "o", remove);
        const remaining = rows.filter((n) => n.id !== item.id);
        check(qc, [...remaining, done]);
        dropNotification(qc, "o", item.id);
        check(qc, remaining);
        qc.clear();
      }
});

// 1ea49016e2. Expiring decisions come first. Other kinds share the approval rank.
test("every pair of waiting notices sorts by decision priority, then newest first", () => {
  const kinds = [
    "browser_handoff",
    "secret_request",
    "agent_question",
    "approval",
    "dm",
    "join_request",
    "team_watch",
  ] as const;
  const rank = [0, 1, 2, 3, 3, 4, 5];
  for (const [a, kind] of kinds.entries())
    for (const [b, other] of kinds.entries()) {
      const older = notification({ id: "old", kind, updatedAt: stamp, waiting: true });
      const newer = notification({ id: "new", kind: other, updatedAt: "2026-02-01T00:00:00.000Z", waiting: true });
      const expected = Number(rank[a]) < Number(rank[b]) ? [older, newer] : [newer, older];
      for (const input of [
        [older, newer],
        [newer, older],
      ])
        expect(sortWaiting(input)).toEqual(expected);
    }
});

test("bulk removal counts each ID once across tabs and pages, then honors a later undo and server counts", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const size of [1, 4, 17])
      for (let mask = 0; mask < 32; mask++) {
        const qc = new Client();
        const rows = sample(15);
        load(qc, rows, size);
        const removed = rows.filter((_, i) => mask & (1 << (i % 5)));
        const ids = removed.map((row) => row.id);
        const other = keys.notificationList("other", "all");
        const untouched = qc.getQueryData(key("all"));
        qc.setQueryData(other, untouched);
        const writes: string[] = [];
        const off = qc.getQueryCache().subscribe((e) => {
          if (e.type === "updated" && e.action.type === "success") writes.push(e.query.queryHash);
        });
        applyNotificationRemovals(qc, "o", [...ids, "unknown", ...ids.reverse()]);
        off();
        expect(writes.length).toBe(new Set(writes).size);
        expect(qc.getQueryData(other)).toBe(untouched);
        const remaining = rows.filter((row) => !removed.includes(row));
        check(qc, remaining);
        const restored = removed[0];
        if (restored) {
          applyUserEvent(qc, "o", { type: "notification.upserted", notification: restored, alert: false });
          check(
            qc,
            rows.filter((row) => row === restored || remaining.includes(row)),
          );
        }
        const before = qc.getQueryData<NotificationCount>(badge);
        expect(applyUserEvent(qc, "o", { type: "notification.counts", unread: 73, waiting: 16 })).toEqual(before);
        for (const f of filters)
          expect(qc.getQueryData<NotificationPages>(key(f))?.pages[0]?.counts).toMatchObject({
            unread: 73,
            waiting: 16,
          });
        expect(qc.getQueryData(badge)).toEqual({ unread: 73, waiting: 16 });
        qc.clear();
      }
});

test("f5fa79ba6c: page reuse follows local midnight, snooze expiry, clock rollback and filter changes", () => {
  const was = process.env.TZ;
  const point = new Date("2026-03-08T05:00:00Z").getTime();
  const iso = (offset: number) => new Date(point + offset).toISOString();
  const row = record({
    age: int(0, 10),
    waiting: bool,
    done: bool,
    read: bool,
    kind: pick(["mention", "reaction", "whatsapp_message", "agent_reply"] as const),
    wake: pick([-1, 1, 2, null]),
  });
  const day = (at: Date) => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / 86_400_000;
  try {
    forAll(
      array(row, { max: 28 }),
      (rows) => {
        const items = rows.map(({ age, waiting, done, read, kind, wake }, i) =>
          notification({
            id: String(i),
            kind,
            waiting,
            doneAt: done ? iso(-i * 3600000) : null,
            readAt: read ? iso(-1) : null,
            updatedAt: iso(-age * 86400000 - i),
            snoozedUntil: wake === null ? null : iso(wake),
          }),
        );
        const page = (items: AppNotification[]) => ({ items, nextCursor: null, counts: totals(items) });
        const data = { pages: [page(items.slice(0, 5)), page(items.slice(5))], pageParams: [null, "b"] };
        for (const zone of ["America/New_York", "America/Lima", "Asia/Tokyo"]) {
          process.env.TZ = zone;
          for (const [delta, filter] of [
            [-1, "all"],
            [0, "all"],
            [1, "all"],
            [2, "all"],
            [-1, "all"],
            [1, "mentions"],
            [1, "unread"],
            [1, "reactions"],
            [1, "waiting"],
            [1, "done"],
            [1, "all"],
          ] as const) {
            const now = new Date(point + delta);
            const view = inboxSections(data, filter, now);
            expect(view.items).toEqual(items);
            const visible = listed(
              items.filter(
                (n) =>
                  n.kind !== "whatsapp_message" &&
                  (filter === "done" || !n.snoozedUntil || n.snoozedUntil <= iso(delta)),
              ),
              filter,
            );
            const time = (n: AppNotification) => (filter === "done" ? (n.doneAt ?? "") : n.updatedAt);
            const waiting = visible
              .filter((n) => filter !== "done" && n.waiting)
              .sort((a, b) => time(b).localeCompare(time(a)));
            const groups = new Map<DayGroup, AppNotification[]>();
            for (const n of visible
              .filter((n) => !waiting.includes(n))
              .sort((a, b) => time(b).localeCompare(time(a)))) {
              const age = day(now) - day(new Date(time(n)));
              const key = age <= 0 ? "today" : age === 1 ? "yesterday" : age < 7 ? "week" : "older";
              groups.set(key, [...(groups.get(key) ?? []), n]);
            }
            expect(view.waiting).toEqual(waiting);
            expect(view.days).toEqual([...groups]);
            expect(inboxSections(data, filter, now)).toBe(view);
          }
        }
        const replacement = { ...data, pages: [page([])] };
        expect(inboxSections(replacement, "all").items).toEqual([]);
      },
      { runs: 40 },
    );
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
});
