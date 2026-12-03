import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  type ApiClient,
  ApiError,
  ASK_AGAIN_MS,
  CHAT_KEPT_MS,
  CHATS_KEPT,
  catchUpChannel,
  createHttpApi,
  createRequester,
  createSnapshot,
  keys,
  type Message,
  messagesQuery,
} from "../src/index";
import { LiveQueryClient } from "../src/lib/live-query-client";

/*
 * Opening a conversation shows what is kept at once and what is new soon after: never behind a request lost on a dead
 * connection, a read thrown away by a reconnect, or a cache emptied while the app was asleep.
 */

const msg = (id: string, over: Partial<Message> = {}): Message => ({
  id,
  channelId: "c1",
  threadId: null,
  author: { type: "person", id: "u1" },
  body: "oi",
  mentionedAgentIds: [],
  agentRunId: null,
  meta: {},
  createdAt: "2026-11-08T21:00:00.000Z",
  ...over,
});

const later = (id: string) => msg(id, { createdAt: "2026-11-08T21:05:00.000Z" });

/** A fetch whose calls wait until answered, failing as a browser's does when stopped. */
function heldFetch() {
  const calls: { signal?: AbortSignal | null; answer: (body: unknown, status?: number) => void; fail: () => void }[] =
    [];
  const fetch = (_url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      calls.push({
        signal: init.signal,
        answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
        fail: () => reject(new TypeError("Failed to fetch")),
      });
    });
  return { fetch, calls };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
};

test("what opens a conversation is asked again within two seconds, long before the read's deadline", () => {
  expect(ASK_AGAIN_MS[0]).toBeLessThanOrEqual(2000);
});

test("a read lost on a dead connection is asked again: the second answers, the first is stopped", async () => {
  const { fetch, calls } = heldFetch();
  const read = createRequester({ fetch })("/x", { askAgainAfterMs: [10] });
  await until(() => calls.length === 2);
  calls[1]?.answer({ n: 2 });
  expect(await read).toEqual({ n: 2 });
  expect(calls[0]?.signal?.aborted).toBe(true);
});

test("a slow first answer still counts after the read was asked again", async () => {
  const { fetch, calls } = heldFetch();
  const read = createRequester({ fetch })("/x", { askAgainAfterMs: [10] });
  await until(() => calls.length === 2);
  calls[0]?.answer({ n: 1 });
  expect(await read).toEqual({ n: 1 });
});

test("one attempt failing leaves the read to the others; the server's refusal ends it", async () => {
  const { fetch, calls } = heldFetch();
  const request = createRequester({ fetch });
  const read = request("/x", { askAgainAfterMs: [10] });
  await until(() => calls.length === 2);
  calls[0]?.fail();
  calls[1]?.answer({ n: 2 });
  expect(await read).toEqual({ n: 2 });
  const refused = request("/x", { askAgainAfterMs: [10] }).catch((e: unknown) => e);
  await until(() => calls.length === 4);
  calls[2]?.answer({ error: { code: "forbidden", message: "no" } }, 403);
  expect(await refused).toBeInstanceOf(ApiError);
});

test("the read's deadline still ends every attempt, and an answered read is never asked again", async () => {
  const { fetch, calls } = heldFetch();
  const request = createRequester({ fetch, readTimeoutMs: 40 });
  const error = await request("/x", { askAgainAfterMs: [10] }).catch((e: unknown) => e);
  expect((error as Error).name).toBe("NetworkError");
  expect(calls.map((c) => c.signal?.aborted)).toEqual([true, true]);
  const read = request("/x", { askAgainAfterMs: [10] });
  await until(() => calls.length === 3);
  calls[2]?.answer({ n: 3 });
  await read;
  await Bun.sleep(30);
  expect(calls).toHaveLength(3);
});

test("the socket's catch-up shows the new message while the conversation's own read hangs", async () => {
  const qc = new LiveQueryClient();
  const key = keys.messages("o1", "c1");
  qc.setQueryData(key, [msg("old")]);
  let reads = 0;
  const api = {
    chat: {
      messages: () => (++reads === 1 ? new Promise<Message[]>(() => {}) : Promise.resolve([msg("old"), later("new")])),
    },
  } as unknown as ApiClient;
  const off = new QueryObserver(qc, { ...messagesQuery(api, "o1", "c1"), refetchOnMount: "always" }).subscribe(
    () => {},
  );
  await until(() => reads === 1);
  await Promise.race([catchUpChannel(api, qc, "o1", "c1"), Bun.sleep(500)]);
  expect(qc.getQueryData<Message[]>(key)?.map((m) => m.id)).toEqual(["old", "new"]);
  off();
  qc.clear();
});

test("a reconnect keeps the messages read already on its way, shows it, and reads once more", async () => {
  const qc = new LiveQueryClient({ defaultOptions: { queries: { retry: false } } });
  const { fetch, calls } = heldFetch();
  const api = createHttpApi({ fetch }) as ApiClient;
  const key = keys.messages("o1", "c1");
  qc.setQueryData(key, [msg("old")]);
  const other = { queryKey: ["org", "o1", "channels"], reads: 0 };
  const offOther = new QueryObserver(qc, { queryKey: other.queryKey, queryFn: async () => ++other.reads }).subscribe(
    () => {},
  );
  const off = new QueryObserver(qc, { ...messagesQuery(api, "o1", "c1"), refetchOnMount: "always" }).subscribe(
    () => {},
  );
  await until(() => calls.length === 1 && other.reads === 1);
  qc.refreshAll();
  await until(() => other.reads === 2);
  expect(calls).toHaveLength(1);
  calls[0]?.answer({ messages: [msg("old"), later("new")] });
  await until(() => calls.length === 2);
  expect(qc.getQueryData<Message[]>(key)?.map((m) => m.id)).toEqual(["old", "new"]);
  calls[1]?.answer({ messages: [msg("old"), later("new"), later("newer")] });
  await until(() => qc.getQueryState(key)?.fetchStatus === "idle");
  expect(qc.getQueryData<Message[]>(key)?.map((m) => m.id)).toEqual(["old", "new", "newer"]);
  off();
  offOther();
  qc.clear();
});

test("the app back in front: the conversation on screen is asked for before the other lists", async () => {
  const qc = new LiveQueryClient();
  const order: string[] = [];
  const watch = (name: string, queryKey: readonly unknown[]) => {
    qc.setQueryData(queryKey, []);
    return new QueryObserver(qc, {
      queryKey,
      queryFn: async () => {
        order.push(name);
        return [];
      },
      refetchOnMount: false,
    }).subscribe(() => {});
  };
  const offs = [watch("list", ["org", "o1", "channels"]), watch("chat", keys.messages("o1", "c1"))];
  await qc.invalidateQueries({ refetchType: "none" });
  qc.refreshOpenChat();
  qc.getQueryCache().onFocus();
  await until(() => order.length === 2);
  expect(order).toEqual(["chat", "list"]);
  for (const off of offs) off();
  qc.clear();
});

test("a conversation left for hours, or brought back from the disk, is still in memory", async () => {
  expect(CHAT_KEPT_MS).toBeGreaterThanOrEqual(24 * 3600_000);
  const key = keys.messages("o1", "c1");
  const api = { chat: { messages: async () => [msg("old")] } } as unknown as ApiClient;
  const qc = new QueryClient();
  qc.setQueryData(["me"], { user: { id: "u1" }, organizations: [] });
  await qc.prefetchQuery(messagesQuery(api, "o1", "c1"));
  expect(qc.getQueryCache().find({ queryKey: key })?.options.gcTime).toBe(CHAT_KEPT_MS);
  let saved: string | null = null;
  const storage = {
    read: async () => saved,
    write: async (v: string) => {
      saved = v;
    },
    remove: async () => {},
  };
  await createSnapshot(qc, storage).flush();
  const next = new QueryClient();
  expect(await createSnapshot(next, storage).restore()).toBe(true);
  const restored = next.getQueryCache().find({ queryKey: key });
  expect(restored?.state.data).toEqual([msg("old")]);
  expect(restored?.gcTime).toBe(CHAT_KEPT_MS);
  qc.clear();
  next.clear();
});

test("only so many conversations stay: the one read longest ago goes, never one on screen or with a message sending", async () => {
  const qc = new QueryClient();
  const api = { chat: { messages: async () => [msg("old")] } } as unknown as ApiClient;
  const at = (id: string, updatedAt: number, list: Message[] = []) =>
    qc.setQueryData(keys.messages("o1", id), list, { updatedAt });
  at("open", 1);
  at("sending", 2, [msg("l", { local: "pending" })]);
  for (let i = 0; i <= CHATS_KEPT; i++) at(`c-${i}`, 10 + i);
  const off = new QueryObserver(qc, { queryKey: keys.messages("o1", "open"), enabled: false }).subscribe(() => {});
  await qc.prefetchQuery(messagesQuery(api, "o1", "now"));
  const has = (id: string) => qc.getQueryData(keys.messages("o1", id)) !== undefined;
  expect([has("open"), has("sending"), has("c-0"), has(`c-${CHATS_KEPT}`), has("now")]).toEqual([
    true,
    true,
    false,
    true,
    true,
  ]);
  off();
  qc.clear();
});
