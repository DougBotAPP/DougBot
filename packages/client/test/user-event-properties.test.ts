import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { applyUserEvent, keys, RealtimeConnection, realtimeUrl, type UserEvent } from "../src";
import { LiveQueryClient } from "../src/lib/live-query-client";
import { fakeSockets } from "./fake-socket";

test("49a4920915, ce055e40ae: membership and role changes refresh directories, counts, agents and routines only in the affected workspace", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const org of ["a", "ab", "b"])
      for (const agents of [[], ["one"], ["one", "one", "two"]]) {
        const qc = new Client();
        const reads = (id: string) => [
          keys.people(id),
          keys.members(id),
          keys.overview(id),
          keys.invitations(id),
          keys.agents(id),
          keys.routines(id),
          keys.roles(id),
          keys.channels(id),
        ];
        for (const id of ["a", "ab", "b"]) for (const key of reads(id)) qc.setQueryData(key, []);
        const event = { type: "org.members", agents };
        applyUserEvent(qc, org, event);
        for (const id of ["a", "ab", "b"])
          for (const key of reads(id)) expect(qc.getQueryState(key)?.isInvalidated).toBe(id === org);
        qc.clear();
      }
});

test("inbox subscribers get one ordered list, other subscribers keep the event stream and can detach", () => {
  for (const n of [2, 3, 200, 511, 512])
    for (const batchFirst of [true, false]) {
      const { last, factory } = fakeSockets();
      const conn = new RealtimeConnection({
        url: realtimeUrl("https://app.example", "a b", { batchRemovals: true }),
        createSocket: factory,
        pingMs: 0,
      });
      const grouped: unknown[] = [];
      const original: UserEvent[] = [];
      const individual = () => conn.onUserEvent((e) => original.push(e));
      const groups = () =>
        conn.onUserEvent(
          (e) => grouped.push(e),
          (ids) => grouped.push(ids),
        );
      const [off, other] = batchFirst ? [groups(), individual()] : [individual(), groups()];
      conn.start();
      last().open();
      expect(last().url).toBe("wss://app.example/api/ws?orgId=a%20b&batchRemovals=1");
      const ids = Array.from({ length: n }, (_, i) => String(i % 93));
      const bulk = { type: "notifications.removed", ids };
      const counts = { type: "notification.counts", unread: 4, waiting: 0 };
      const single = { type: "notification.removed", id: "tail" };
      const send = (event: UserEvent) => last().push({ type: "event", scope: "user", event });
      for (const malformed of [undefined, [], ["a", null], [""], 12]) last().push({ ...bulk, ids: malformed });
      last().push(bulk);
      send(counts);
      send(single);
      off();
      other();
      last().push(bulk);
      expect(grouped).toEqual([ids, counts, single]);
      expect(original).toEqual([...ids.map((id) => ({ type: "notification.removed", id })), counts, single]);
      conn.stop();
    }
});

test("individual subscribers can leave midway through a batch without reordering other listeners", () => {
  for (const leaveAfter of [1, 2, 3]) {
    const { last, factory } = fakeSockets();
    const conn = new RealtimeConnection({ url: "ws://test", createSocket: factory, pingMs: 0 });
    const seen: string[] = [];
    const off = conn.onUserEvent((e) => {
      if ("id" in e) {
        seen.push(`a${e.id}`);
        if (Number(e.id) === leaveAfter) off();
      }
    });
    conn.onUserEvent((e) => {
      if ("id" in e) seen.push(`b${e.id}`);
    });
    conn.start();
    last().open();
    const ids = ["1", "2", "3"];
    last().push({ type: "notifications.removed", ids });
    expect(seen).toEqual(ids.flatMap((id) => (Number(id) <= leaveAfter ? [`a${id}`, `b${id}`] : [`b${id}`])));
    conn.stop();
  }
});

test("another device's follow changes only the named header and the channel list in this workspace", () => {
  for (const Client of [QueryClient, LiveQueryClient])
    for (const following of [false, true]) {
      const qc = new Client();
      const header = { unread: 7, following: !following, canManage: true };
      const keysToKeep = [
        keys.threadInfo("o", "neighbor"),
        keys.threadInfo("other", "t"),
        keys.threadInfo("other", "neighbor"),
      ];
      const current = keys.threadInfo("o", "t");
      for (const key of [current, ...keysToKeep]) qc.setQueryData(key, header);
      for (const org of ["o", "other"]) qc.setQueryData(keys.channels(org), []);
      for (const threadId of ["t", "missing", "t"])
        applyUserEvent(qc, "o", { type: "thread.follow", channelId: "c", threadId, following });
      expect(qc.getQueryData(current)).toEqual({ ...header, following });
      for (const key of keysToKeep) expect(qc.getQueryData(key)).toBe(header);
      expect(qc.getQueryState(keys.threadInfo("o", "missing"))).toBeUndefined();
      expect(qc.getQueryState(keys.channels("o"))?.isInvalidated).toBe(true);
      expect(qc.getQueryState(keys.channels("other"))?.isInvalidated).toBe(false);
      qc.clear();
    }
});
