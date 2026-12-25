import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  type ApiClient,
  ApiError,
  ASK_AGAIN_MS,
  CHAT_KEPT_MS,
  CHATS_KEPT,
  catchUpChannel,
  catchUpWorkspace,
  createHttpApi,
  createRequester,
  createSnapshot,
  keys,
  MESSAGES_PAGE,
  type Message,
  messagesQuery,
  messagesServed,
  openConversation,
  REOPEN_NEWER_MS,
  type WorkView,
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

/** An API whose message reads are recorded with what they asked (`after` or a whole page) and answered from `server`. */
function recordingApi(server: () => Message[]) {
  const asked: { after?: string; limit?: number }[] = [];
  const api = {
    chat: {
      messages: async (_o: string, _c: string, options: { after?: string; limit?: number } = {}) => {
        asked.push({ after: options.after, limit: options.limit });
        const all = server();
        return options.after ? all.filter((m) => m.createdAt > (options.after as string)) : all;
      },
    },
  } as unknown as ApiClient;
  return { api, asked };
}

test("opening a conversation reads its page once: the socket's catch-up asks only for what came after it", async () => {
  const qc = new QueryClient();
  const key = keys.messages("o1", "c1");
  let server = [msg("old")];
  const { api, asked } = recordingApi(() => server);
  const close = openConversation(qc, "o1", "c1");
  const off = new QueryObserver(qc, messagesQuery(api, "o1", "c1")).subscribe(() => {});
  // The subscription is confirmed while the page is on its way; an answer posted in between comes after.
  const caught = catchUpChannel(api, qc, "o1", "c1");
  server = [msg("old"), later("new")];
  await caught;
  expect(asked.map((a) => (a.after ? "after" : "page"))).toEqual(["page", "after"]);
  expect(qc.getQueryData<Message[]>(key)?.map((m) => m.id)).toEqual(["old", "new"]);
  off();
  close();
  qc.clear();
});

test("a catch-up whose gap is a page or more reads the page whole", async () => {
  const qc = new QueryClient();
  const many = Array.from({ length: MESSAGES_PAGE }, (_, i) =>
    msg(`n-${i}`, { createdAt: new Date(Date.parse("2026-11-08T22:00:00.000Z") + i * 1000).toISOString() }),
  );
  qc.setQueryData(keys.messages("o1", "c1"), [msg("old")]);
  const { api, asked } = recordingApi(() => [msg("old"), ...many]);
  const off = new QueryObserver(qc, { ...messagesQuery(api, "o1", "c1"), staleTime: Infinity }).subscribe(() => {});
  await catchUpChannel(api, qc, "o1", "c1");
  expect(asked.map((a) => (a.after ? "after" : "page"))).toEqual(["after", "page"]);
  off();
  qc.clear();
});

test("a conversation left and opened again moments later reads only what came after; after a reconnect, whole", async () => {
  const qc = new QueryClient();
  const key = keys.messages("o1", "c1");
  let server = [msg("old")];
  const { api, asked } = recordingApi(() => server);
  const shown = () => new QueryObserver(qc, messagesQuery(api, "o1", "c1")).subscribe(() => {});
  let close = openConversation(qc, "o1", "c1");
  let off = shown();
  await until(() => qc.getQueryState(key)?.fetchStatus === "idle" && asked.length === 1);
  off();
  close();
  // Its close still marks it: the next showing reads.
  expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  server = [msg("old"), later("new")];
  close = openConversation(qc, "o1", "c1");
  off = shown();
  await until(() => asked.length === 2 && qc.getQueryState(key)?.fetchStatus === "idle");
  expect(asked[1]?.after).toBeDefined();
  expect(qc.getQueryData<Message[]>(key)?.map((m) => m.id)).toEqual(["old", "new"]);
  off();
  close();
  // The socket came back after a gap: nothing kept from before counts.
  await catchUpWorkspace(qc, true);
  close = openConversation(qc, "o1", "c1");
  off = shown();
  await until(() => asked.length === 3 && qc.getQueryState(key)?.fetchStatus === "idle");
  expect(asked[2]?.after).toBeUndefined();
  off();
  close();
  qc.clear();
});

test("past the window, a conversation opened again reads its page whole", async () => {
  const qc = new QueryClient();
  const key = keys.messages("o1", "c1");
  const { api, asked } = recordingApi(() => [msg("old")]);
  let close = openConversation(qc, "o1", "c1");
  let off = new QueryObserver(qc, messagesQuery(api, "o1", "c1")).subscribe(() => {});
  await until(() => asked.length === 1 && qc.getQueryState(key)?.fetchStatus === "idle");
  off();
  const realNow = Date.now;
  close();
  Date.now = () => realNow() + REOPEN_NEWER_MS + 1;
  try {
    close = openConversation(qc, "o1", "c1");
  } finally {
    Date.now = realNow;
  }
  off = new QueryObserver(qc, messagesQuery(api, "o1", "c1")).subscribe(() => {});
  await until(() => asked.length === 2 && qc.getQueryState(key)?.fetchStatus === "idle");
  expect(asked[1]?.after).toBeUndefined();
  off();
  close();
  qc.clear();
});

test("a list brought back from the disk is not the server's: a short copy is no conversation's start until a page is read", async () => {
  const saved = new QueryClient();
  saved.setQueryData(["me"], { user: { id: "u1" }, organizations: [] });
  const { api } = recordingApi(() => [msg("old")]);
  await saved.prefetchQuery(messagesQuery(api, "o1", "c1"));
  expect(messagesServed(saved, "o1", "c1")).toBe(true);
  let text: string | null = null;
  const storage = {
    read: async () => text,
    write: async (v: string) => {
      text = v;
    },
    remove: async () => {},
  };
  await createSnapshot(saved, storage).flush();
  const next = new QueryClient();
  expect(await createSnapshot(next, storage, { revalidate: "stale" }).restore()).toBe(true);
  expect(next.getQueryData<Message[]>(keys.messages("o1", "c1"))?.map((m) => m.id)).toEqual(["old"]);
  // Restored with its age: not marked to read again at once.
  expect(next.getQueryState(keys.messages("o1", "c1"))?.isInvalidated).toBe(false);
  expect(messagesServed(next, "o1", "c1")).toBe(false);
  // Saved a moment ago, it is still fresh by its age: the screen reads it once it shows (here, asked outright).
  await next.fetchQuery({ ...messagesQuery(api, "o1", "c1"), staleTime: 0 });
  expect(messagesServed(next, "o1", "c1")).toBe(true);
  saved.clear();
  next.clear();
});

test("catchUpChannel reaches back to cover an earlier message with an in-flight receipt", async () => {
  const qc = new QueryClient();
  const openMsg = msg("old-open", {
    createdAt: "2026-11-08T20:00:00.000Z",
    receipts: {
      seenBy: ["a1"],
      pickedBy: ["a1"],
      handled: [{ agentId: "a1", runId: "r1", status: "running" }],
    },
  });
  const idleMsg = msg("idle-new", { createdAt: "2026-11-08T21:05:00.000Z" });
  qc.setQueryData(keys.messages("o1", "c1"), [openMsg, idleMsg]);
  const updatedOpen: Message = {
    ...openMsg,
    receipts: {
      seenBy: ["a1"],
      pickedBy: ["a1"],
      handled: [{ agentId: "a1", runId: "r1", status: "waiting_input" }],
    },
  };
  const { api, asked } = recordingApi(() => [updatedOpen, idleMsg]);
  const off = new QueryObserver(qc, { ...messagesQuery(api, "o1", "c1"), staleTime: Infinity }).subscribe(() => {});
  const read = await catchUpChannel(api, qc, "o1", "c1");
  expect(asked).toHaveLength(1);
  expect(asked[0]?.after).toBe(new Date(Date.parse(openMsg.createdAt) - 60_000).toISOString());
  expect(read.find((m) => m.id === "old-open")?.receipts?.handled[0]?.status).toBe("waiting_input");
  off();
  qc.clear();
});

test("reopening a conversation with an active longWork reaches back to refresh the anchor when it finished", async () => {
  const qc = new QueryClient();
  const key = keys.messages("o1", "c1");
  const liveWork: WorkView = {
    id: "w1",
    agentId: "a1",
    channelId: "c1",
    title: "Editar reels",
    status: "live",
    state: "working",
    how: "agent",
    anchorMessageId: "anchor",
    threadId: "anchor",
    homeThreadId: null,
    runId: "r1",
    requestedByUserId: "u1",
    startedAt: "2026-11-08T18:00:00.000Z",
    finishedAt: null,
    nextUpdateAt: "2026-11-08T21:10:00.000Z",
    estimateAt: null,
    lastUpdate: { text: "Vídeo final montado e subindo.", at: "2026-11-08T20:55:00.000Z", seq: 2 },
    question: null,
    plan: [{ id: "p1", text: "Escolher tomadas", state: "doing" }],
    issue: null,
    resultMessageId: null,
    queuePosition: null,
    pausedUntil: null,
    canceledByUserId: null,
    canceledByAgentId: null,
    errorCode: null,
  };
  const anchor = msg("anchor", {
    author: { type: "agent", id: "a1" },
    body: "Vou cuidar disso.",
    createdAt: "2026-11-08T18:00:00.000Z",
    longWork: liveWork,
  });
  const middle = msg("mid", { createdAt: "2026-11-08T20:50:00.000Z" });
  let server: Message[] = [anchor, middle];
  const { api, asked } = recordingApi(() => server);
  const shown = () => new QueryObserver(qc, messagesQuery(api, "o1", "c1")).subscribe(() => {});
  let close = openConversation(qc, "o1", "c1");
  let off = shown();
  await until(() => asked.length === 1 && qc.getQueryState(key)?.fetchStatus === "idle");
  off();
  close();

  // While away (< REOPEN_NEWER_MS), the work completes and delivers the final video reply.
  const doneWork: WorkView = {
    ...liveWork,
    status: "done",
    state: null,
    nextUpdateAt: null,
    finishedAt: "2026-11-08T21:00:00.000Z",
    resultMessageId: "delivery",
  };
  const delivery = msg("delivery", {
    author: { type: "agent", id: "a1" },
    agentRunId: "r1",
    body: "Vídeo final entregue!",
    meta: { workEnd: { id: "w1", status: "done" } },
    createdAt: "2026-11-08T21:00:00.000Z",
  });
  server = [{ ...anchor, longWork: doneWork }, middle, delivery];
  close = openConversation(qc, "o1", "c1");
  off = shown();
  await until(() => asked.length === 2 && qc.getQueryState(key)?.fetchStatus === "idle");
  expect(asked[1]?.after).toBe(new Date(Date.parse(anchor.createdAt) - 60_000).toISOString());
  expect(qc.getQueryData<Message[]>(key)?.find((m) => m.id === "anchor")?.longWork?.status).toBe("done");
  off();
  close();
  qc.clear();
});
