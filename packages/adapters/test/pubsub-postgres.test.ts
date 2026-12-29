import { expect, test } from "bun:test";
import postgres from "postgres";
import { createPostgresPubSub, postgresJsNotifier, type RealtimeEvent } from "../src/pubsub";

/** A real server only (`TEST_DATABASE_URL`): two processes are two sets of connections, which PGlite doesn't have. */
const server = process.env.TEST_DATABASE_URL;

test.skipIf(!server)("an event published by one process reaches the other, and its own subscribers once", async () => {
  const open = () => postgres(server as string, { max: 1, onnotice: () => {} });
  const clients = [open(), open()];
  const [a, b] = await Promise.all(clients.map((c) => createPostgresPubSub(postgresJsNotifier(c, open))));
  if (!a || !b) throw new Error("no pub/sub");
  const topic = `channel:${crypto.randomUUID()}`;
  const heard: Record<"a" | "b", RealtimeEvent[]> = { a: [], b: [] };
  try {
    a.subscribe(topic, (e) => void heard.a.push(e));
    b.subscribe(topic, (e) => void heard.b.push(e));
    const events: RealtimeEvent[] = Array.from({ length: 20 }, (_, n) => ({ type: "test.event", n }));
    for (const period of [1, 2, 3, 7, 199]) {
      for (let n = 0; n < 205; n++) events.push({ type: "agent.tool.output", text: String(n % period) });
    }
    events.push({ type: "done" });
    for (const event of events) await a.publish(topic, event);
    for (let i = 0; i < 100 && (heard.b.at(-1)?.type !== "done" || heard.a.at(-1)?.type !== "done"); i++)
      await Bun.sleep(50);
    expect(heard.b.length).toBe(events.length);
    expect(heard.b).toEqual(events);
    expect(heard.a).toEqual(events);
    const cards: RealtimeEvent[] = [];
    for (const n of [1, 2000, 4000, 16000, 30000]) {
      const card = { id: "w1", title: "🚀".repeat(n) };
      const draft = { type: "agent.draft", at: -1, text: "", cards: [card] };
      cards.push(draft, draft, { type: "agent.draft", at: 0, text: "::card[w1]" });
    }
    cards.push({ type: "end" });
    for (const event of cards) await a.publish(topic, event);
    for (let i = 0; i < 100 && (heard.a.at(-1)?.type !== "end" || heard.b.at(-1)?.type !== "end"); i++)
      await Bun.sleep(50);
    for (const received of Object.values(heard)) expect(received.slice(events.length)).toEqual(cards);
  } finally {
    await Promise.all([a.close?.(), b.close?.()]);
    await Promise.all(clients.map((c) => c.end({ timeout: 5 })));
  }
});
