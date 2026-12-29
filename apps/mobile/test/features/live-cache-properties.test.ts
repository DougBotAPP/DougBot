import { expect, test } from "bun:test";
import { type ChannelEvent, keys, type Message } from "@dougbot/client";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { QueryClient } from "@tanstack/react-query";
import { applyToCache, cacheContinued } from "../../src/features/chat/live-cache";

const channelId = "c";
const messageId = "m";
const apply = (qc: QueryClient, event: object) =>
  applyToCache(qc, "o", channelId, { channelId, ...event } as ChannelEvent);

test("7ecbb56172: an answer elsewhere reaches every loaded copy, including older pages, in this chat alone", () => {
  forAll(tuple(array(int(0, 3)), pick(["canceled", "stepLimit", "workEnd"])), ([ids, key]) => {
    const qc = new QueryClient();
    const rows = [...ids, 0].map((id) => ({ id: id ? String(id) : messageId, meta: { [key]: { detail: true } } }));
    const current = [keys.messages("o", "c"), keys.thread("o", "c", "t")];
    const other = [keys.messages("other", "c"), keys.thread("o", "other", "t"), keys.channelMembers("o", "c")];
    const older = keys.olderPages("o", "c");
    for (const k of [...current, ...other]) qc.setQueryData(k, rows);
    qc.setQueryData(older, { pages: rows, done: true });
    const question = { messageId, id: "q", status: "answered" };
    const secretRequest = { messageId, id: "s", status: "delivered" };
    const reactions = [{ reaction: "+1", userIds: ["p"] }];
    apply(qc, { type: "question.answered", question });
    apply(qc, { type: "secret.updated", secretRequest });
    apply(qc, { type: "message.reactions", messageId, reactions });
    cacheContinued(qc, "o", "c", messageId, "new");
    const expected = rows.map((r) =>
      r.id !== messageId
        ? r
        : { ...r, reactions, meta: { question, secretRequest, [key]: { detail: true, continuedRunId: "new" } } },
    );
    expect(qc.getQueryData(keys.reactions("o", messageId))).toEqual(reactions);
    for (const k of current) expect(qc.getQueryData(k)).toEqual(expected);
    expect(qc.getQueryData(older)).toEqual({ pages: expected, done: true });
    for (const k of other) expect(qc.getQueryData(k)).toBe(rows);
    qc.clear();
  });
});

test("a missing message never clears a pending refresh or rewrites an unrelated channel list", () => {
  for (const n of [1, 32, 256]) {
    const qc = new QueryClient();
    const list = keys.thread("o", "c", "t");
    const rows = Array.from({ length: n }, (_, i) => ({ id: String(i) }) as Message);
    qc.setQueryData(list, rows);
    void qc.invalidateQueries({ queryKey: list });
    const before = qc.getQueryState(list);
    apply(qc, { type: "question.asked", question: { messageId } });
    apply(qc, { type: "message.reactions", messageId, reactions: [] });
    cacheContinued(qc, "o", "c", messageId, "new");
    expect(qc.getQueryState(list)).toBe(before);
    qc.clear();
  }
});

test("thread events preserve private fields, remove deleted headers and never refetch sibling conversations", () => {
  for (const change of [
    "title",
    "created",
    "moved",
    "context",
    "returned",
    "closed",
    "reopened",
    "archived",
    "unarchived",
    "deleted",
  ]) {
    for (const withThread of [true, false]) {
      const qc = new QueryClient();
      const one = keys.threadInfo("o", "t");
      const personal = { following: true, canManage: true, unread: 7, task: { id: "private" } };
      const current = { id: "t", title: "Old", ...personal };
      const thread = withThread
        ? { id: "t", title: "New", following: false, canManage: false, unread: 0, task: null }
        : undefined;
      const lists = [keys.unreadThreads("o"), keys.channelThreads("o", "c", "all"), keys.threadList("o", {})];
      const affected = [keys.messages("o", "c"), keys.thread("o", "c", "t")];
      const untouched = [
        keys.threadInfo("o", "sibling"),
        keys.thread("o", "c", "sibling"),
        keys.thread("other", "c", "t"),
        keys.messages("o", "elsewhere"),
      ];
      for (const key of [...lists, ...affected, ...untouched]) qc.setQueryData(key, []);
      qc.setQueryData(one, current);
      apply(qc, { type: "thread.updated", threadId: "t", change, thread });
      if (change === "deleted") expect(qc.getQueryState(one)).toBeUndefined();
      else {
        expect(qc.getQueryData(one)).toEqual(thread ? { ...thread, ...personal } : current);
        expect(qc.getQueryState(one)?.isInvalidated).toBe(!thread);
      }
      for (const key of untouched) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
      for (const key of lists) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
      for (const key of affected)
        expect(qc.getQueryState(key)?.isInvalidated).toBe(
          ["created", "moved", "context", "returned", "deleted"].includes(change),
        );
      qc.clear();
    }
  }
});
