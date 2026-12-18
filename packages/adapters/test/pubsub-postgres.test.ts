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
    const events = Array.from({ length: 20 }, (_, n) => ({ type: "test.event", n }));
    for (const event of events) await a.publish(topic, event);
    for (let i = 0; i < 100 && (heard.b.length < 20 || heard.a.length < 20); i++) await Bun.sleep(50);
    expect(heard.b).toEqual(events);
    expect(heard.a).toEqual(events);
  } finally {
    await Promise.all([a.close?.(), b.close?.()]);
    await Promise.all(clients.map((c) => c.end({ timeout: 5 })));
  }
});
