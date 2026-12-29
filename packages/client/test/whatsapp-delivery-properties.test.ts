import { expect, test } from "bun:test";
import { hashKey, matchQuery, QueryClient, type QueryKey } from "@tanstack/react-query";
import type { ApiClient } from "../src/api/client";
import { keys } from "../src/api/keys";
import { LiveQueryClient } from "../src/lib/live-query-client";
import { applyWhatsAppEvent } from "../src/whatsapp/events";
import {
  applyLocalChatPreviews,
  enqueueWhatsAppChatSend,
  invalidateWhatsAppChatSend,
  markWhatsAppFetchStart,
  reconcileWhatsAppPage0,
  subscribeWhatsAppLane,
} from "../src/whatsapp/send-store";
import type { WhatsAppMessagePage, WhatsAppSendInput } from "../src/whatsapp/types";

const ids = ["org", "account", "chat"] as const;
const page: WhatsAppMessagePage = {
  chat: {
    id: "chat",
    phone: null,
    name: "Example",
    group: false,
    lastAt: null,
    lastText: "",
    lastKind: "text",
    lastFromMe: false,
    unread: 0,
    agent: null,
    agentQuietUntil: null,
    agentNote: "",
  },
  messages: [],
  next: null,
};
function api(send: (text: string) => Promise<{ messageId?: string; chatId: string }>) {
  return {
    whatsapp: { send: (_org: string, _account: string, input: WhatsAppSendInput) => send(input.text) },
  } as unknown as ApiClient;
}
const oldServer = api(async () => ({ chatId: "chat" }));

test("f0504a21b9: reentrant optimistic notifications cannot overtake the original send, including after errors", async () => {
  for (const size of [2, 3, 7])
    for (const failure of [-1, 0, 1]) {
      const qc = new LiveQueryClient();
      const calls: string[] = [];
      const client = api(async (text) => {
        calls.push(text);
        if (Number(text) === failure) throw new Error("offline");
        return { chatId: "chat" };
      });
      const sends: Promise<unknown>[] = [];
      let next = 0;
      const send = () =>
        sends.push(enqueueWhatsAppChatSend(qc, client, "org", "account", { chatId: "chat", text: String(next++) }));
      const off = subscribeWhatsAppLane(qc, ...ids, () => {
        if (next < size) send();
      });
      send();
      const results = await Promise.allSettled(sends);
      off();
      expect(calls).toEqual(Array.from({ length: size }, (_, i) => String(i)));
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(Number(failure >= 0));
      qc.clear();
    }
});

test("f0504a21b9: a page from a pruned lane cannot erase later legacy sends, regardless of completion order", async () => {
  for (const n of [2, 5, 16]) {
    const qc = new LiveQueryClient();
    const off = subscribeWhatsAppLane(qc, ...ids, () => {});
    const start = () => markWhatsAppFetchStart(qc, ...ids);
    const stale = Array.from({ length: n }, start);
    off();
    await enqueueWhatsAppChatSend(qc, oldServer, "org", "account", { chatId: "chat", text: "fresh" });
    const read = (epoch: number, aborted = false) =>
      reconcileWhatsAppPage0(qc, ...ids, page, epoch, aborted).messages.map((m) => m.body);
    for (const epoch of stale.reverse()) expect(read(epoch)).toEqual(["fresh"]);
    expect(read(start(), true)).toEqual(["fresh"]);
    expect(read(start())).toEqual([]);
    qc.clear();
  }
});

test("a server id's optimistic key only follows its own workspace, number and chat", async () => {
  const qc = new LiveQueryClient();
  const server = api(async () => ({ chatId: "chat", messageId: "same" }));
  const rows = new Map<string, string>();
  for (const [org, account, chat] of [
    ids,
    ["other", "account", "chat"],
    ["org", "other", "chat"],
    ["org", "account", "other"],
  ] as const) {
    await enqueueWhatsAppChatSend(qc, server, org, account, { chatId: chat, text: "ok" });
    const row = reconcileWhatsAppPage0(qc, org, account, chat, page, 0, false).messages[0];
    if (!row?.clientId) throw new Error("missing optimistic row");
    rows.set(row.clientId, chat);
    const { clientId: _, ...message } = row;
    for (const [o, a, c] of [ids, [org, account, chat], ["unrelated", "number", "chat"]] as const) {
      const data = reconcileWhatsAppPage0(qc, o, a, c, { ...page, messages: [{ ...message, chatId: c }] }, 0, false);
      expect(data.messages[0]?.clientId).toBe(
        o === "unrelated"
          ? undefined
          : o === "org" && a === "account" && c === "chat"
            ? rows.keys().next().value
            : row.clientId,
      );
    }
  }
  expect(rows.size).toBe(4);
  qc.clear();
});

test("a newer inbound preview wins over a settled optimistic send even in the same millisecond", async () => {
  const qc = new LiveQueryClient();
  await enqueueWhatsAppChatSend(qc, oldServer, "org", "account", { chatId: "chat", text: "mine" });
  const sent = reconcileWhatsAppPage0(qc, ...ids, page, 0, false).messages[0];
  if (!sent) throw new Error("missing sent row");
  for (const us of ["001", "100", "999"]) {
    const chat = { ...page.chat, lastAt: sent.at.replace("Z", `${us}Z`), lastText: "incoming" };
    expect(applyLocalChatPreviews(qc, "org", "account", { chats: [chat], next: null }).chats[0]).toBe(chat);
  }
  qc.clear();
});

test("file searches with different page sizes cannot reuse a truncated result and media refreshes them all", () => {
  for (const q of ["", "pdf", "42"]) {
    const qc = new LiveQueryClient();
    const files = [undefined, 1, 25, 100].map((limit) => keys.whatsappAccountFiles("org", "account", q, limit));
    for (const k of files) qc.setQueryData(k, true);
    expect(qc.getQueryCache().getAll()).toHaveLength(files.length);
    const event = { type: "whatsapp.changed", accountId: "account", chatId: "chat", scope: "media" };
    applyWhatsAppEvent(qc, "org", event);
    for (const k of files) expect(qc.getQueryState(k)?.isInvalidated).toBe(true);
    qc.clear();
  }
});

test("959edef3e8: sending or receiving never scans unrelated cached workspaces", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  for (let i = 0; i < 200; i++) {
    qc.setQueryData(keys.whatsappMessages("org", "account", String(i)), i);
    qc.setQueryData(keys.messages("other", String(i)), i);
  }
  const get = cache.getAll.bind(cache);
  let scans = 0;
  cache.getAll = () => {
    scans++;
    return get();
  };
  for (const scope of ["message", "media", "meta", "group"]) {
    const event = { type: "whatsapp.changed", accountId: "account", chatId: "chat", scope };
    applyWhatsAppEvent(qc, "org", event);
  }
  invalidateWhatsAppChatSend(qc, ...ids);
  expect(scans).toBe(0);
  qc.clear();
});

test("logical WhatsApp refresh cannot cross workspaces through a custom hash", () => {
  for (const Client of [QueryClient, LiveQueryClient]) {
    const qc = new Client();
    const cache = qc.getQueryCache();
    const unrelated = cache.build(qc, {
      queryKey: keys.whatsappMessages("other", "account", "chat"),
      queryKeyHashFn: () => "other",
    });
    qc.setQueryData(keys.whatsappMessages(...ids), []);
    invalidateWhatsAppChatSend(qc, ...ids);
    expect(unrelated.state.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.whatsappMessages(...ids))?.isInvalidated).toBe(true);
    qc.clear();
  }
});

test("every WhatsApp prefix, including partial filters, preserves TanStack membership and insertion order", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  const filters = new Map<string, QueryKey>();
  for (const o of ["one", "two"])
    for (const a of ["overview", "b", "b:c", ""])
      for (const c of ["", "c:d", "d", "chats"]) {
        for (const key of [
          keys.whatsappOverview(o),
          keys.whatsappChats(o, a),
          keys.whatsappChats(o, a, { q: c, filter: "new" }),
          keys.whatsappMessages(o, a, c),
          keys.whatsappChatMedia(o, a, c, "all"),
          keys.whatsappChatDetails(o, a, c),
          keys.whatsappAccountFiles(o, a, c, 10),
        ]) {
          qc.setQueryData(key, true);
          for (let i = 3; i <= key.length; i++) filters.set(hashKey(key.slice(0, i)), key.slice(0, i));
        }
        filters.set(o + a, [...keys.whatsappChats(o, a), { filter: "new" }]);
      }
  for (const change of [
    () => {},
    () => qc.removeQueries({ queryKey: keys.whatsappMessages("one", "b", "d") }),
    () => qc.clear(),
  ]) {
    change();
    const all = cache.getAll();
    for (const queryKey of filters.values()) {
      const expected = all.filter((q) => matchQuery({ queryKey }, q));
      expect(cache.findAll({ queryKey }).map((q) => q.queryHash)).toEqual(expected.map((q) => q.queryHash));
    }
  }
});
