import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import type { ChannelEvent } from "../src/api/types";
import { applyReceiptEvent, type ReceiptPhase, type ReceiptsState, receiptTicks } from "../src/realtime/receipts";
import {
  applyTyping,
  applyTypingEvent,
  expireTyping,
  TYPING_SEND_EVERY_MS,
  typingFrames,
  typingIn,
} from "../src/realtime/typing";

const agent = pick(["a", "b", "c", "d", "e"]);
const routing = { type: "message.routing", channelId: "c", messageId: "m", step: "plan" } as const;
const routed = (seenBy: string[], pickedBy: string[]) =>
  ({ type: "message.routed", messageId: "m", channelId: "c", seenBy, pickedBy, strategy: "router" }) as const;

test("f0f0b193d9: the clock appears before the router speaks and a delayed start never brings it back", () => {
  forAll(tuple(array(agent), array(agent)), ([seen, picked]) => {
    const pending = applyReceiptEvent({}, routing);
    expect(pending.m?.picking).toBe(true);
    expect(receiptTicks(pending.m)).toBe("clock");
    expect(applyReceiptEvent(pending, routing)).toBe(pending);
    const result = applyReceiptEvent(pending, routed(seen, picked));
    expect(result.m?.picking).toBeUndefined();
    expect(receiptTicks(result.m)).toBe(picked.length ? "clock" : "checks");
    expect(applyReceiptEvent(result, routing)).toBe(result);
  });
});

test("routing preserves first appearance, replaces guesses and cannot undo work even on replay", () => {
  const phase = pick<ReceiptPhase>([
    "seen",
    "picked",
    "claimed",
    "waiting",
    "asking",
    "outage",
    "queued",
    "away",
    "plan",
    "budget",
    "line",
    "handled",
    "passed",
    "canceled",
    "failed",
    "no_ai",
  ]);
  forAll(tuple(array(tuple(agent, phase)), array(agent), array(agent)), ([before, seen, picked]) => {
    const prior = new Map(before);
    const state: ReceiptsState = { m: { agents: [...prior], routed: false } };
    const event = routed(seen, picked);
    const actual = applyReceiptEvent(state, event);
    const order = [...new Set([...prior.keys(), ...seen, ...picked])];
    expect(actual.m?.agents).toEqual(
      order.map((id) => {
        const p = prior.get(id);
        return [id, p && p !== "seen" && p !== "picked" ? p : picked.includes(id) ? "picked" : "seen"];
      }),
    );
    expect(applyReceiptEvent(actual, event)).toEqual(actual);
    expect(state.m?.agents).toEqual([...prior]);
  });
});

test("b856341eba: recording follows text immediately and even a bodyless post clears only its author", () => {
  forAll(tuple(int(0, TYPING_SEND_EVERY_MS - 1), bool, bool), ([gap, thread, body]) => {
    const frame = typingFrames();
    expect(frame(0, "@ada help")).toBe("typing");
    expect(frame(gap, undefined, "voice", true)).toBeNull();
    expect(frame(gap, undefined, "voice")).toBe("typing");
    const where = thread ? "t" : null;
    const others = applyTyping(applyTyping({}, "c", "other", 0), "d", "me", 0);
    const state = applyTyping(others, "c", "me", gap, 6000, where, "voice");
    expect(typingIn(state, "c", gap, "other", where)).toEqual([{ id: "me", kind: "voice" }]);
    const posted = {
      type: "message.created",
      messageId: "m",
      channelId: "c",
      ...(body ? { message: { author: { type: "person", id: "me" } } } : { authorUserId: "me" }),
    } as ChannelEvent;
    const done = applyTypingEvent(state, posted, gap);
    expect(done).toEqual(others);
    expect(done.d).toBe(others.d);
    expect(applyTypingEvent(done, posted, gap)).toBe(done);
  });
});

test("expiry keeps exactly the last still-live frame per user and preserves untouched channels", () => {
  forAll(tuple(array(tuple(agent, agent, int(0, 20))), int(0, 20)), ([frames, now]) => {
    const state = frames.reduce((s, [c, u, ttl]) => applyTyping(s, c, u, 0, ttl), {} as ReturnType<typeof applyTyping>);
    const next = expireTyping(state, now);
    for (const [id, users] of Object.entries(state)) {
      const live = Object.entries(users).filter(([, v]) => v.until > now);
      expect(next[id]).toEqual(Object.fromEntries(live));
      if (live.length === Object.keys(users).length) expect(next[id]).toBe(users);
    }
    expect(expireTyping(next, now)).toBe(next);
  });
});
