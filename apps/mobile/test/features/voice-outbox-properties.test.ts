import { expect, test } from "bun:test";
import { keys, type Message } from "@dougbot/client";
import { LiveQueryClient } from "@dougbot/client/lib/live-query-client";
import { byTime, messageKey } from "@dougbot/client/lib/message-order";
import { array, forAll, pick } from "@dougbot/ui/testing/property";
import { showBubbles, voiceLanes } from "../../src/features/voice/bubbles";
import { localVoiceMessage, voiceFields } from "../../src/features/voice/logic";
import type { VoiceSend } from "../../src/features/voice/outbox";

const take = (i: number, extra: Partial<VoiceSend> = {}): VoiceSend => ({
  clientId: `k${i}`,
  authorId: "u",
  orgId: "o",
  channelId: "c",
  threadId: null,
  replyTo: null,
  server: "here",
  language: null,
  file: `${i}.m4a`,
  durationMs: 1200,
  peaks: [0.1, 0.2],
  createdAt: new Date(1e12 + (i % 7)).toISOString(),
  ...extra,
});
const channel = keys.messages("o", "c");
const thread = keys.thread("o", "c", "t");

test("e3b9812ff6: a retry can hold only the rest of the same server, organization, channel and thread", () => {
  const variants: Partial<VoiceSend>[] = [
    {},
    { server: "there" },
    { orgId: "b" },
    { channelId: "b" },
    { threadId: "b" },
    { channelId: "c|a", threadId: "b" },
    { threadId: "a|b" },
  ];
  forAll(array(pick(variants), { max: 100 }), (changes) => {
    const queue = changes.map((change, i) => take(i, change));
    const lanes = [...voiceLanes(queue).values()];
    expect(lanes.flat()).toHaveLength(queue.length);
    for (const lane of lanes) {
      const first = lane[0];
      expect(lane).toEqual(
        queue.filter(
          (x) =>
            x.server === first?.server &&
            x.orgId === first.orgId &&
            x.channelId === first.channelId &&
            x.threadId === first.threadId,
        ),
      );
    }
  });
});

test("restoring any number of queued recordings writes each loaded list once and never seeds closed threads", () => {
  for (const size of [8, 50, 251]) {
    const qc = new LiveQueryClient();
    qc.setQueryData(channel, []);
    qc.setQueryData(thread, []);
    const takes = Array.from({ length: size }, (_, i) =>
      take(i, { threadId: [null, "t", "closed"][i % 3] ?? null, tries: i % 4 }),
    );
    let writes = 0;
    const off = qc.getQueryCache().subscribe((e) => {
      if (e.type === "updated" && e.action.type === "success") writes++;
    });
    showBubbles(qc, "o", takes, "here");
    const expected = takes.map(localVoiceMessage).sort(byTime);
    expect(qc.getQueryData(channel)).toEqual(expected);
    expect(qc.getQueryData(thread)).toEqual(expected.filter((m) => m.threadId === "t"));
    expect(qc.getQueryData(keys.thread("o", "c", "closed"))).toBeUndefined();
    expect(writes).toBe(2);
    off();
    qc.clear();
  }
});

test("restored recordings stay at their original place and organization, including old entries without a place", () => {
  const qc = new LiveQueryClient();
  qc.setQueryData(channel, []);
  const only = take(1, { server: undefined });
  showBubbles(qc, "o", [take(0, { server: "elsewhere" }), only, take(2, { orgId: "other" })], "here");
  expect(qc.getQueryData(channel)).toEqual([localVoiceMessage(only)]);
  qc.clear();
});

test("2bcbcd5c62: late acceptance never reinstates a pending copy after its real message, even in a thread", () => {
  for (const inThread of [true, false])
    for (const sameAuthor of [true, false])
      for (const accepted of [true, false]) {
        const qc = new LiveQueryClient();
        const item = take(1, { threadId: inThread ? "t" : null });
        const local = localVoiceMessage(item);
        const other = localVoiceMessage({ ...item, authorId: sameAuthor ? "u" : "v" });
        const real: Message = { ...other, local: undefined, id: "real" };
        qc.setQueryData(channel, inThread ? [local] : sameAuthor ? [real] : [real, local]);
        if (inThread) qc.setQueryData(thread, [real]);
        showBubbles(qc, "o", [{ ...item, accepted }], "here");
        const onChannel = qc.getQueryData<Message[]>(channel) ?? [];
        const inList = qc.getQueryData<Message[]>(inThread ? thread : channel) ?? [];
        expect(inList.filter((m) => messageKey(m) === messageKey(real))).toEqual([real]);
        expect(onChannel.filter((m) => m.local)).toHaveLength(sameAuthor ? 0 : 1);
        if (!sameAuthor) expect(onChannel.find((m) => m.local)?.meta?.voiceAccepted).toBe(accepted || undefined);
        qc.clear();
      }
});

test("8b08337d37: waiting takes keep the last error and two missed attempts mark the bubble failed", () => {
  for (const tries of [0, 1, 2, 3, 100])
    for (const error of [undefined, "HTTP 503", "offline"]) {
      const item = take(1, { tries, lastError: error });
      const m = localVoiceMessage(item);
      expect(m.local).toBe(tries >= 2 ? "failed" : "pending");
      expect(m.meta?.sendError).toBe(error);
      const fields = Object.fromEntries(voiceFields(item));
      expect(Object.keys(fields)).toEqual(["durationMs", "peaks", "clientId"]);
    }
});

test("a late acceptance cannot reopen a closed thread or put a removed recording back on the channel", () => {
  for (const threadId of [null, "closed"]) {
    const qc = new LiveQueryClient();
    const item = take(1, { threadId });
    qc.setQueryData(channel, []);
    showBubbles(qc, "o", [item], "here");
    expect(qc.getQueryData<Message[]>(channel)).toHaveLength(1);
    qc.setQueryData(channel, []);
    showBubbles(qc, "o", [{ ...item, accepted: true }], "here");
    expect(qc.getQueryData(channel)).toEqual([]);
    expect(qc.getQueryData(keys.thread("o", "c", "closed"))).toBeUndefined();
    qc.clear();
  }
});
