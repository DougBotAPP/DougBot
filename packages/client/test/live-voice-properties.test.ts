import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, record, string, tuple } from "@dougbot/ui/testing/property";
import { LiveChannel, legMessage, readLegMessage } from "../src/lib/live-leg";
import { iceRecovery, needsIceRestart, offerDecision, roomPeer } from "../src/lib/live-peer";

test("9b03240262: a handled delegation never also sends the meeting-notes fallback", () => {
  const request = record({ id: string(), target: pick(["responses", "host", undefined]), hasDelegate: bool });
  forAll(request, ({ id, target, hasDelegate }) => {
    const data = JSON.stringify({ type: "session.delegation.created", delegation: { id, target } });
    const result = readLegMessage(data, hasDelegate);
    expect(result?.event).toEqual(JSON.parse(data));
    if (!id || hasDelegate) expect(result?.reply).toBeUndefined();
    else
      expect(JSON.parse(result?.reply ?? "null")).toMatchObject({ type: "session.thinking.append", delegation_id: id });
    expect(result?.delegate).toBe(id && hasDelegate && target !== "responses" ? id : undefined);
  });
});

test("9b03240262: an answer stays tied to the delegation, unlike instructions and catch-up notes", () => {
  forAll(tuple(string({ min: 1 }), int(0, 3600)), ([id, length]) => {
    const content = `first${"…".repeat(length)}last`;
    expect(JSON.parse(legMessage.commentary(id, content))).toEqual({
      type: "session.commentary.append",
      delegation_id: id,
      content: content.slice(0, 1800),
    });
    expect(JSON.parse(legMessage.instruct(content))).toEqual({
      type: "session.instructions.append",
      delegation_id: null,
      content: content.slice(0, 1800),
    });
    expect(JSON.parse(legMessage.note(content))).toEqual({
      type: "session.thinking.append",
      delegation_id: null,
      content: content.slice(-1800),
    });
  });
});

test("22bb2e1a38: each network interruption has one deadline, canceled on recovery or immediate on failure", () => {
  const blip = record({
    changes: array(pick(["disconnected", "checking", "new"])),
    final: pick(["failed", "connected", "completed"]),
  });
  forAll(array(blip, { min: 1 }), (interruptions) => {
    let waiting = false;
    for (const { changes, final } of interruptions) {
      const actions = ["disconnected", ...changes, final].map((state) => {
        const action = iceRecovery(state, waiting);
        if (action !== "keep") waiting = action === "schedule";
        return action;
      });
      expect(actions.filter((action) => action !== "keep")).toEqual([
        "schedule",
        final === "failed" ? "restart" : "cancel",
      ]);
      expect(waiting).toBe(false);
    }
  });
});

test("22bb2e1a38: signaling recovery and expired timers only restart peers still down", () => {
  const states = ["new", "checking", "connected", "completed", "disconnected", "failed", "closed"];
  expect(states.filter(needsIceRestart)).toEqual(["disconnected", "failed"]);
});

test("22bb2e1a38: concurrent negotiations keep early ICE candidates isolated and only one peer yields", () => {
  forAll(
    tuple(string(), string(), array(record({ candidate: string() }), { min: 1 }), bool),
    ([a, b, candidates, makingOffer]) => {
      const left = roomPeer({}, `${a}:1`, `${b}:2`);
      const right = roomPeer({}, `${b}:2`, `${a}:1`);
      left.pendingIce.push(...candidates);
      expect(right.pendingIce).toEqual([]);
      const state = makingOffer ? "stable" : "have-local-offer";
      const decisions = [left, right].map((peer) => {
        expect(offerDecision(peer, "offer", "stable")).toBe("accept");
        peer.makingOffer = makingOffer;
        expect(offerDecision(peer, "answer", state)).toBe("accept");
        return offerDecision(peer, "offer", state);
      });
      expect(decisions.sort()).toEqual(["ignore", "rollback"]);
    },
  );
});

test("every cut of a whole character stays whole on both sides of the voice context limit", () => {
  for (const mark of ["🧭", "𐐷", "😀", "🧑🏽‍🚀"]) {
    for (let i = 0; i <= mark.length; i++) {
      const left = "x".repeat(1800 - i) + mark;
      const right = mark + "x".repeat(1800 - i);
      for (const [sent, original, head] of [
        [legMessage.commentary(null, left), left, true],
        [legMessage.instruct(left), left, true],
        [legMessage.note(right), right, false],
      ] as const) {
        const { content } = JSON.parse(sent);
        expect(content.length).toBeGreaterThanOrEqual(1799);
        expect(content.length).toBeLessThanOrEqual(1800);
        expect(new TextDecoder().decode(new TextEncoder().encode(content))).toBe(content);
        expect(head ? original.startsWith(content) : original.endsWith(content)).toBe(true);
      }
    }
  }
});

test("voice queues drain once, and only the closed event acknowledges a concurrent close", async () => {
  for (const size of [0, 1, 2, 9, 65]) {
    let ends = 0;
    const reasons: string[] = [];
    const sent: string[] = [];
    class TestChannel extends LiveChannel {
      readonly channel = { readyState: "open", send: (data: string) => sent.push(data) };
      readonly pc = {
        close: () => {
          ends++;
        },
      };
      constructor() {
        super({ closed: (reason) => reasons.push(reason) });
      }
      message(data: string) {
        this.receive(data);
      }
    }
    const leg = new TestChannel();
    const notes = Array.from({ length: size }, (_, i) => String(i));
    for (const n of notes) leg.note(n);
    for (const bad of ["null", "3", "[]", "{}", "{"]) leg.message(bad);
    expect(sent).toEqual([]);
    leg.message('{"type":"session.started"}');
    leg.message('{"type":"session.started"}');
    expect(sent).toEqual(notes.map(legMessage.note));
    const close = () => leg.close(async () => {});
    const pending = Array.from({ length: size + 1 }, close);
    leg.message('{"type":"delta","text":"session.closed"}');
    await Bun.sleep(0);
    expect(ends).toBe(0);
    for (const reason of ["done", "duplicate"]) leg.message(JSON.stringify({ type: "session.closed", reason }));
    await Promise.all(pending);
    expect(ends).toBe(1);
    expect(reasons).toEqual(["done"]);
    expect(sent).toEqual([...notes.map(legMessage.note), legMessage.close]);
  }
});
