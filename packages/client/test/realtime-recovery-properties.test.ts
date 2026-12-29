import { expect, test } from "bun:test";
import { MISSED_MESSAGE_GRACE_MS as grace, RealtimeConnection } from "../src/realtime/connection";
import { appendOutput, applyChannelEvent, emptyStreams, type LiveOutput, nextDraft } from "../src/realtime/streams";
import { fakeSockets } from "./fake-socket";
import { fakeClock } from "./live-helpers";

function setup() {
  const { last, factory } = fakeSockets();
  const clock = fakeClock();
  const conn = new RealtimeConnection({
    url: "ws://test",
    createSocket: factory,
    timers: clock.timers,
    now: clock.now,
    pingMs: 0,
    backoffMs: [10, 20],
  });
  const listen = (id: string) => conn.subscribe(id, () => {});
  const leave = listen("a");
  listen("b");
  conn.start();
  last().open();
  last().sent.length = 0;
  const notice = (messageId: string, channelId = "a", readAt: string | null = null) =>
    last().push({
      type: "event",
      scope: "user",
      event: { type: "notification.upserted", notification: { source: { channelId, messageId }, readAt } },
    });
  const hear = (messageId: string, channelId = "a") =>
    last().push({ type: "event", channelId, event: { type: "message.created", messageId, channelId } });
  return { conn, last, clock, notice, hear, leave, listen };
}

const repair = (channelId: string) => [
  { type: "unsubscribe", channelId },
  { type: "subscribe", channelId },
];

test("dcd18f93de: the first unresolved message in each open channel triggers one catch-up", () => {
  for (let mask = 0; mask < 256; mask++) {
    const { conn, last, clock, notice, hear } = setup();
    let received = 0;
    conn.onUserEvent(() => received++);
    notice("closed", "c");
    notice("read", "a", "2026-01-01");
    const missing = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const mode = (mask >> (2 * i)) & 3;
      const id = String(i);
      const channel = i % 2 ? "b" : "a";
      if (mode === 0) hear(id, channel);
      notice(id, channel);
      if (mode === 1) hear(id, channel);
      if (mode === 3) notice(id, channel);
      if (mode >= 2) missing.add(channel);
    }
    expect(received).toBe(6 + [0, 2, 4, 6].filter((n) => ((mask >> n) & 3) === 3).length);
    expect(clock.pending()).toBe(missing.size);
    clock.advance(grace - 1);
    expect(last().sent).toEqual([]);
    clock.advance(1);
    expect(last().sent).toEqual([...missing].flatMap(repair));
    expect(clock.pending()).toBe(0);
    conn.stop();
  }
});

test("dcd18f93de: delivery of the oldest leaves the next deadline intact, duplicates never postpone it", () => {
  for (const skew of [1, 50, grace / 2, grace - 1]) {
    const { conn, last, clock, notice, hear } = setup();
    notice("first");
    clock.advance(skew);
    notice("next");
    hear("first");
    clock.advance(grace - 1);
    notice("next");
    expect(last().sent).toEqual([]);
    clock.advance(1);
    expect(last().sent).toEqual(repair("a"));
    clock.advance(grace);
    expect(last().sent).toEqual(repair("a"));
    conn.stop();
  }
});

test("confirmed delivery stays resolved even when newer traffic evicts the ID from recent history", () => {
  for (const n of [499, 500, 501, 2048]) {
    const { conn, last, clock, notice, hear } = setup();
    notice("first");
    hear("first");
    for (let i = 0; i < n; i++) hear(String(i), "b");
    clock.advance(grace);
    expect(last().sent).toEqual([]);
    conn.stop();
  }
});

test("a fresh subscription, confirmation or connection supersedes all previous checks", () => {
  for (const change of ["reopen", "restart", "reconnect", "ack"]) {
    const { conn, last, clock, notice, leave, listen } = setup();
    const old = last();
    notice("old");
    clock.advance(grace - 1);
    if (change === "ack") old.push({ type: "subscribed", channelId: "a" });
    if (change === "reopen") {
      leave();
      listen("a");
    }
    if (change === "restart") {
      conn.stop();
      conn.start();
      last().open();
    }
    if (change === "reconnect") {
      old.drop();
      conn.reconnectNow();
      last().open();
    }
    last().sent.length = 0;
    expect(clock.pending()).toBe(0);
    if (old !== last()) old.push({ type: "error", code: "rate_limited" });
    notice("new");
    clock.advance(grace - 1);
    expect(last().sent).toEqual([]);
    clock.advance(1);
    expect(last().sent).toEqual(repair("a"));
    conn.stop();
  }
});

test("8ab69b37c6: backoff applies once per unconfirmed channel and ends on confirmation or last listener", () => {
  for (const type of ["unsubscribed", "forbidden", "rate_limited"]) {
    for (const end of ["confirmed", "gone", "exhausted"]) {
      const { conn, last, clock, leave } = setup();
      const push = (frame: unknown) => last().push(frame);
      push({ type: "subscribed", channelId: "b" });
      const fail = () =>
        push(
          type === "unsubscribed"
            ? { type, channelId: "a" }
            : { type: "error", code: type, ...(type === "forbidden" ? { channelId: "a" } : {}) },
        );
      for (const ms of [10, 20]) {
        last().sent.length = 0;
        fail();
        fail();
        clock.advance(ms - 1);
        expect(last().sent).toEqual([]);
        if (ms === 20 && end === "confirmed") push({ type: "subscribed", channelId: "a" });
        if (ms === 20 && end === "gone") leave();
        if (ms === 20 && end !== "exhausted") expect(clock.pending()).toBe(0);
        clock.advance(1);
        expect(last().sent).toEqual(
          ms === 10 || end === "exhausted" ? [repair("a")[1]] : end === "gone" ? [repair("a")[0]] : [],
        );
      }
      if (end === "exhausted") fail();
      expect(clock.pending()).toBe(0);
      conn.stop();
    }
  }
});

test("repeated wake signals during a reconnect share the opening socket and ignore late closes", () => {
  for (const n of [1, 2, 8, 64]) {
    const { conn, last, clock, notice } = setup();
    const old = last();
    old.drop();
    conn.reconnectNow();
    const opening = last();
    for (let i = 0; i < n; i++) conn.reconnectNow();
    expect(last()).toBe(opening);
    opening.open();
    opening.sent.length = 0;
    notice("live");
    old.drop();
    clock.advance(grace);
    expect(opening.sent).toEqual(repair("a"));
    conn.stop();
  }
});

test("releasing an old listener again cannot cancel recovery for a new subscription using the same function", () => {
  for (const n of [1, 2, 8]) {
    const { conn, last, clock, notice } = setup();
    const listener = () => {};
    const other = n === 1 ? undefined : conn.subscribe("c", () => {});
    const release = conn.subscribe("c", listener);
    release();
    conn.subscribe("c", listener);
    last().sent.length = 0;
    notice("live", "c");
    for (let i = 0; i < n; i++) release();
    other?.();
    clock.advance(grace);
    expect(last().sent).toEqual(repair("c"));
    conn.stop();
  }
});

test("waking from the status callback consumes the scheduled retry before it can replace a live socket", () => {
  for (const delay of [0, 9, 10, 100]) {
    const { conn, last, clock } = setup();
    conn.onStatus((status) => {
      if (status === "reconnecting") conn.reconnectNow();
    });
    last().drop();
    const opening = last();
    opening.open();
    clock.advance(delay);
    expect(last()).toBe(opening);
    expect(conn.status).toBe("open");
    expect(clock.pending()).toBe(0);
    conn.stop();
  }
});

test("49d3f23568: opening mid-answer waits for a complete draft, then catches up and follows new cuts", () => {
  for (const key of ["1.0", "1.1", "23.0"])
    for (const body of ["ok", "uma linha\ne outra", "a🚀b", "字".repeat(77)]) {
      for (let i = 1; i <= body.length; i++) {
        const delta = { key, at: i, text: body.slice(i) };
        const missing = nextDraft({ key: "old", text: "other" }, delta);
        expect(missing).toEqual({ key, text: "" });
        const full = nextDraft(missing, { key, at: 0, text: body });
        expect(nextDraft(full, delta)).toEqual(full);
        expect(nextDraft(full, { key, at: -1, text: "" })).toBe(full);
        expect(nextDraft(full, { key, at: body.length, text: "." })).toEqual({ key, text: `${body}.` });
        expect(nextDraft(full, { key, at: 0, text: "" })).toEqual({ key, text: "" });
      }
    }
});

test("687497144c: scrolling tool output retains the longest whole-character suffix with its streams", () => {
  for (let mask = 0; mask < 64; mask++) {
    const parts: LiveOutput[] = ["foo", "🚀", "z", "a📦b", "字", "🎉"].map((text, i) => ({
      text,
      stream: mask & (1 << i) ? "stdout" : "stderr",
    }));
    for (let limit = 0; limit < 18; limit++) {
      let held: LiveOutput[] = [];
      const chars: LiveOutput[] = [];
      for (const part of parts) {
        const previous = structuredClone(held);
        const next = appendOutput(held, part, limit);
        expect(held).toEqual(previous);
        held = next;
        for (const text of part.text) chars.push({ text, stream: part.stream });
        while (chars.reduce((total, x) => total + x.text.length, 0) > limit) chars.shift();
        expect(held.flatMap((p) => Array.from(p.text, (text) => ({ text, stream: p.stream })))).toEqual(chars);
        expect(held.every((p, i) => p.text.length && p.stream !== held[i - 1]?.stream)).toBe(true);
      }
    }
  }
});

// c4dfefe7f3, 754af26aa1. The current protocol sends draft offsets and a fresh key per attempt.
test("the first draft chunk starts a run and only the latest attempt supplies its words", () => {
  const base = { type: "agent.draft", channelId: "c", runId: "r", threadId: "m", agentId: "a" } as const;
  for (const width of [1, 2, 7, 32])
    for (const attempts of [1, 2, 8]) {
      let state = emptyStreams;
      for (let i = 1; i <= attempts; i++) {
        const key = `${i}.0`,
          text = `attempt ${i}${"! ".repeat(attempts - i + 1)}`;
        for (let at = 0; at < text.length; at += width) {
          state = applyChannelEvent(state, { ...base, key, at, text: text.slice(at, at + width) });
          expect(state.runs.r?.draft).toEqual({ key, text: text.slice(0, at + width) });
        }
        state = applyChannelEvent(state, {
          ...base,
          key,
          at: -1,
          text: "",
          cards: [{ id: "w1", kind: "page", title: key, url: "https://example.org" }],
        });
        expect(state.runs.r?.draft).toEqual({ key, text });
        expect(state.runs.r?.cards?.w1?.title).toBe(key);
      }
    }
});
