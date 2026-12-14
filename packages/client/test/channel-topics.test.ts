import { expect, test } from "bun:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import {
  applyUnreadEvent,
  channelThreadsQuery,
  channelTopics,
  createApiClient,
  keys,
  markChannelTopicsReadOptions,
  olderUnreadTopicsQuery,
  type ThreadInfo,
} from "../src/index";

const through = "2026-12-10T11:35:12.000Z";
const path = "/api/app/organizations/org/channels/c1/threads";
const topic = (id: string, unread = 0, patch: Partial<ThreadInfo> = {}) =>
  ({ id, unread, channelId: "c1", state: "open", following: true, ...patch }) as ThreadInfo;

test("the newest and oldest of 101 topics remain reachable without a write or a false single result", async () => {
  const calls: string[] = [];
  const firstPage = Array.from({ length: 100 }, (_, index) => topic(`t${index}`, index ? 0 : 7));
  const api = createApiClient({
    fetch: async (url, init) => {
      calls.push(`${init.method} ${url}`);
      return Response.json(
        calls.length === 1
          ? { threads: firstPage, nextCursor: "tail", readThrough: through }
          : { threads: [topic("t100", 1)], nextCursor: null, readThrough: "later" },
      );
    },
  });
  const qc = new QueryClient();
  const first = await qc.fetchQuery(channelThreadsQuery(api, "org", "c1", "all"));
  expect(channelTopics("c1", first)).toMatchObject({ unread: [], readThrough: undefined });
  const older = await qc.fetchQuery(olderUnreadTopicsQuery(api, "org", "c1", "me", first));
  const all = channelTopics("c1", first, older);
  expect(all.threads).toHaveLength(101);
  expect(all.unread.map((item) => item.id)).toEqual(["t0", "t100"]);
  expect(all.readThrough).toBe(through);
  const readNewest = { ...first, threads: [topic("t0"), ...first.threads.slice(1)] };
  expect(channelTopics("c1", readNewest, older).unread.map((item) => item.id)).toEqual(["t100"]);
  expect(calls).toEqual([`GET ${path}?tab=all&limit=100`, `GET ${path}?tab=all&unreadOnly=true&cursor=tail&limit=100`]);
});

test("older servers page without a new filter or unsafe bulk read; unrelated and duplicate rows stay out", async () => {
  const first = { threads: [topic("first", 2), topic("plain")], nextCursor: "second" };
  const calls: string[] = [];
  const api = createApiClient({
    fetch: async (url) => {
      calls.push(url);
      return Response.json(
        calls.length === 1
          ? {
              threads: [
                topic("first", 2),
                topic("muted", 5, { following: false }),
                topic("archive", 1, { state: "archived" }),
                topic("other", 8, { channelId: "c2" }),
                topic("old", 0),
              ],
              nextCursor: "third",
            }
          : { threads: [topic("closed", 3, { state: "closed" })], nextCursor: null },
      );
    },
  });
  const qc = new QueryClient();
  const query = olderUnreadTopicsQuery(api, "org", "c1", "me", first);
  const all = channelTopics("c1", first, await qc.fetchQuery(query));
  expect(all.unread.map((item) => item.id)).toEqual(["first", "closed"]);
  expect(all.readThrough).toBeUndefined();
  expect(calls).toEqual([`${path}?tab=all&cursor=second&limit=100`, `${path}?tab=all&cursor=third&limit=100`]);
  expect(qc.getQueryData(olderUnreadTopicsQuery(api, "org", "c1", "other", first).queryKey)).toBeUndefined();
});

test("a repeated cursor does not turn an incomplete page into the result", async () => {
  const first = { threads: [topic("first", 1)], nextCursor: "same" };
  const api = createApiClient({ fetch: async () => Response.json(first) });
  const qc = new QueryClient();
  const query = olderUnreadTopicsQuery(api, "org", "c1", "me", first);
  await expect(qc.fetchQuery(query)).rejects.toThrow("Incomplete thread list");
  expect(qc.getQueryData(query.queryKey)).toBeUndefined();
});

test("bulk reads use the original cutoff in batches, refresh on partial failure and stop on account change", async () => {
  const qc = new QueryClient();
  qc.setQueryData(keys.me, { user: { id: "me" } });
  const key = keys.channelThreads("org", "c1", "all");
  qc.setQueryData(key, { threads: [topic("unconfirmed", 1)], nextCursor: null });
  const ids = Array.from({ length: 201 }, (_, index) => `topic-${index}`);
  const calls: unknown[] = [];
  const api = createApiClient({
    fetch: async (url, init) => {
      calls.push([init.method, url, JSON.parse(String(init.body))]);
      return new Response(null, { status: calls.length === 2 ? 403 : 204 });
    },
  });
  const mutation = new MutationObserver(qc, markChannelTopicsReadOptions(api, qc, "org", "c1"));
  await expect(mutation.mutate({ ids, through, userId: "me" })).rejects.toThrow();
  expect(calls).toEqual([
    ["POST", `${path}/read`, { ids: ids.slice(0, 100), through }],
    ["POST", `${path}/read`, { ids: ids.slice(100, 200), through }],
  ]);
  expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  expect(qc.getQueryData(key)).toMatchObject({ threads: [{ id: "unconfirmed", unread: 1 }] });
  qc.setQueryData(keys.me, { user: { id: "other" } });
  await expect(mutation.mutate({ ids, through, userId: "me" })).rejects.toThrow("Account changed");
  expect(calls).toHaveLength(2);
});

test("a private bulk event refreshes the affected topics without erasing replies newer than the cutoff", () => {
  const qc = new QueryClient();
  for (const id of ["one", "two", "other"]) qc.setQueryData(keys.threadInfo("org", id), topic(id, 1));
  const event = {
    type: "thread.read",
    channelId: "c1",
    threadId: "one",
    threadIds: ["one", "two"],
    lastReadAt: through,
  };
  applyUnreadEvent(qc, "org", event);
  for (const id of ["one", "two"]) {
    expect(qc.getQueryState(keys.threadInfo("org", id))?.isInvalidated).toBe(true);
    expect(qc.getQueryData(keys.threadInfo("org", id))).toMatchObject({ unread: 1 });
  }
  expect(qc.getQueryState(keys.threadInfo("org", "other"))?.isInvalidated).toBe(false);
});
