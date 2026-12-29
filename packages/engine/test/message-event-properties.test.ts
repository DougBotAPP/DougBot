import { expect, test } from "bun:test";
import { channelTopic, createMemoryPubSub, MAX_NOTIFY_BYTES, type RealtimeEvent } from "@dougbot/adapters";
import { publishMessageCreated } from "../src/events";
import type { MessageView } from "../src/messages";

// c18a17e1d8. A live answer must be reconciled even when its text cannot travel in the event.
test("every message size preserves the run, thread and author across the inline byte boundary", async () => {
  const bus = createMemoryPubSub();
  const events: RealtimeEvent[] = [];
  const topic = channelTopic("room");
  bus.subscribe(topic, (event) => events.push(event));
  for (const type of ["person", "agent"] as const) {
    for (const threadId of [null, "thread"]) {
      const row: MessageView = {
        id: "post",
        author: { type, id: "writer" },
        threadId,
        channelId: "room",
        agentRunId: type === "agent" ? "run" : null,
        body: "",
        meta: {},
        clientId: null,
        mentionedAgentIds: [],
        mentionedUserIds: [],
        createdAt: new Date(0).toISOString(),
      };
      for (const text of ["x", "🌱", '"', "\n"]) {
        for (const bytes of [5999, 6000, 6001, 8000, 40000]) {
          const left = bytes - Buffer.byteLength(JSON.stringify(row));
          const width = Buffer.byteLength(JSON.stringify(text)) - 2;
          const message = { ...row, body: text.repeat(Math.floor(left / width)) + "x".repeat(left % width) };
          expect(Buffer.byteLength(JSON.stringify(message))).toBe(bytes);
          await publishMessageCreated(bus, message);
          expect(events).toHaveLength(1);
          const event = events.pop();
          expect(Buffer.byteLength(JSON.stringify({ t: topic, e: event }))).toBeLessThanOrEqual(MAX_NOTIFY_BYTES);
          expect(event).toEqual({
            type: "message.created",
            channelId: "room",
            messageId: "post",
            ...(bytes <= 6000
              ? { message }
              : { threadId, agentRunId: row.agentRunId, authorUserId: type === "person" ? "writer" : null }),
          });
        }
      }
    }
  }
});
