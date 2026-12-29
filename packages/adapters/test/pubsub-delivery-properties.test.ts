import { expect, test } from "bun:test";
import {
  createMemoryPubSub,
  createPostgresPubSub,
  listenResumedTopic,
  MAX_NOTIFY_BYTES,
  PayloadTooLargeError,
} from "../src/pubsub";

// 4b377850e5, 1e81b48ae9, 64f7c26c87. Each gap must be announced even if it
// happens while a previous recovery is being acknowledged. Close drains the tail.
test("overflow during a pending NOTIFY preserves the newest events and announces every new gap", async () => {
  for (const extra of [0, 199, 200, 201, 1401, 20202]) {
    const first = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let hear: (payload: string) => void = () => {};
    const delivered: number[] = [];
    const marks: number[] = [];
    let closed = false;
    const send = async (payloads: string[]) => {
      for (const payload of payloads) hear(payload);
      if (marks.length === 1) {
        first.resolve();
        await resume.promise;
      }
    };
    const bus = await createPostgresPubSub({
      async listen(_, handler) {
        hear = handler;
        return async () => {
          closed = true;
        };
      },
      notify: (_, payload) => send([payload]),
      notifyMany: (_, payloads) => send(payloads),
    });
    bus.subscribe("room", (e) => delivered.push(Number(e.n)));
    bus.subscribe(listenResumedTopic, () => marks.push(delivered.length));
    const total = 10001 + extra;
    try {
      for (let n = 0; n < 10001; n++) await bus.publish("room", { type: "write", n });
      await first.promise;
      for (let n = 10001; n < total; n++) await bus.publish("room", { type: "write", n });
    } finally {
      resume.resolve();
      await bus.close?.();
    }
    const start = Math.max(201, total - 10000);
    expect(closed).toBe(true);
    expect(delivered).toEqual([
      ...Array.from({ length: 200 }, (_, i) => i + 1),
      ...Array.from({ length: total - start }, (_, i) => start + i),
    ]);
    expect(marks).toEqual(extra > 200 ? [200, 400] : [200]);
  }
});

test("reconnected listeners announce each gap once regardless of which topic arrives next", async () => {
  for (const topic of ["room", "other", 'quoted"room', "pubsub.heartbeat"]) {
    let reconnect: () => void = () => {};
    let hear: (payload: string) => void = () => {};
    const bus = await createPostgresPubSub({
      async listen(_, handler, onListen) {
        hear = handler;
        reconnect = () => onListen?.();
        reconnect();
        return async () => {};
      },
      async notify() {},
    });
    let count = 0;
    bus.subscribe(listenResumedTopic, () => count++);
    const deliver = () => hear(JSON.stringify({ t: topic, e: { type: "update" } }));
    try {
      deliver();
      expect(count).toBe(0);
      for (let gaps = 1; gaps <= 4; gaps++) {
        for (let n = 0; n < gaps; n++) reconnect();
        expect(count).toBe(gaps - 1);
        deliver();
        deliver();
        expect(count).toBe(gaps);
      }
    } finally {
      await bus.close?.();
    }
  }
});

async function loopback() {
  let hear = (_: string) => {};
  let reconnect = () => {};
  const payloads: string[] = [];
  const send = async (_: string, payload: string) => {
    payloads.push(payload);
    hear(payload);
  };
  const bus = await createPostgresPubSub({
    async listen(_, fn, ready) {
      hear = fn;
      reconnect = () => ready?.();
      reconnect();
      return async () => {};
    },
    notify: send,
    async notifyMany(topic, batch) {
      for (const p of batch) await send(topic, p);
    },
  });
  return { bus, payloads, hear, reconnect };
}

for (const backend of ["memory", "pg"])
  test(`a stale unsubscribe never removes a later listener on ${backend}`, async () => {
    for (const other of [false, true])
      for (const same of [false, true]) {
        const bus = backend === "pg" ? (await loopback()).bus : createMemoryPubSub();
        const seen: string[] = [];
        const handle = () => seen.push("old");
        const off = bus.subscribe("room", handle);
        if (other) bus.subscribe("room", () => seen.push("other"));
        const duplicate = bus.subscribe("room", handle);
        off();
        bus.subscribe("room", same ? handle : () => seen.push("new"));
        for (const cancel of [off, duplicate, off]) cancel();
        await bus.publish("room", { type: "test" });
        await bus.close?.();
        expect(seen).toEqual([...(other ? ["other"] : []), same ? "old" : "new"]);
      }
  });

const cardOfSize = (bytes: number) => {
  const card = { id: "w1", title: "" };
  const draft = { type: "agent.draft", at: -1, text: "", cards: [card] };
  const n = bytes - Buffer.byteLength(JSON.stringify({ t: "room", e: draft }));
  card.title = "🚀".repeat(Math.floor(n / 4)) + "é".repeat((n % 4) >> 1) + "x".repeat(n % 2);
  return draft;
};
test("a draft crosses notification boundaries intact, and no incomplete card reaches subscribers", async () => {
  const { bus, payloads, hear, reconnect } = await loopback();
  const heard: unknown[] = [];
  bus.subscribe("room", (e) => heard.push(e));
  try {
    for (const n of [7899, 7900, 7901, 15600, 24321, 131072]) {
      const card = cardOfSize(n);
      payloads.length = 0;
      await bus.publish("room", card);
      for (let i = 0; i < 100 && !heard.length; i++) await Bun.sleep(1);
      expect(heard.splice(0)).toEqual([card]);
      expect(payloads.length === 1).toBe(n <= MAX_NOTIFY_BYTES);
      for (const p of payloads) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(MAX_NOTIFY_BYTES);
      for (let cut = 1; cut < payloads.length; cut++) {
        payloads.slice(0, cut).forEach(hear);
        reconnect();
        payloads.slice(cut).forEach(hear);
        payloads.filter((_, i) => i !== cut).forEach(hear);
        expect(heard).toEqual([]);
        payloads.forEach(hear);
        expect(heard.splice(0)).toEqual([card]);
      }
    }
    await expect(bus.publish("room", cardOfSize(131073))).rejects.toBeInstanceOf(PayloadTooLargeError);
    await expect(bus.publish("room", { ...cardOfSize(7901), type: "other.event" })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  } finally {
    await bus.close?.();
  }
});

test("queue wrap, batch boundaries and eviction never split a multipart card", async () => {
  for (const count of [177, 178, 199, 200, 9977, 9978, 9999, 10000]) {
    let hear = (_: string) => {};
    const seen: unknown[] = [];
    const groups = new Map<string, number>();
    let batch = 0;
    const send = async (payloads: string[]) => {
      batch++;
      for (const payload of payloads) {
        if (payload.startsWith("!")) {
          const id = payload.slice(1, 37);
          groups.set(id, groups.get(id) ?? batch);
          expect(groups.get(id)).toBe(batch);
        }
        hear(payload);
      }
    };
    const bus = await createPostgresPubSub({
      async listen(_, fn) {
        hear = fn;
        return async () => {};
      },
      notify: (_, value) => send([value]),
      notifyMany: (_, values) => send(values),
    });
    const card = cardOfSize(131072);
    let gaps = 0;
    bus.subscribe("room", (e) => seen.push(e));
    bus.subscribe(listenResumedTopic, () => gaps++);
    try {
      await bus.publish("room", card);
      for (let i = 0; i < count; i++) await bus.publish("other", { type: "test", i });
      await bus.publish("room", card);
    } finally {
      await bus.close?.();
    }
    const overflow = count + 46 > 10000;
    expect(gaps).toBe(Number(overflow));
    expect(seen).toEqual(overflow ? [card] : [card, card]);
    expect(groups.size).toBe(seen.length);
  }
});
