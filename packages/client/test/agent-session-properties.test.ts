import { expect, test } from "bun:test";
import { array, bool, forAll, int, tuple } from "@dougbot/ui/testing/property";
import { type AgentCallOptions, AgentSession } from "../src/lib/agent-call";

function session() {
  const closed: string[] = [];
  const leg = {
    session: { id: "s" },
    close: async (end: (id: string) => Promise<void>) => {
      closed.push("leg");
      await end("s");
    },
  };
  const pending = Promise.withResolvers<typeof leg>();
  class Call extends AgentSession<{ turns: number }, typeof leg> {
    mic = null;
    opens = 0;
    open() {
      this.opens++;
      return pending.promise;
    }
    release() {
      closed.push("release");
    }
    history() {
      return { turns: this.state.turns + 1 };
    }
    event(type: string, delta?: string) {
      this.voiceEvent({ type, delta });
    }
  }
  const api = {
    liveVoice: {
      endSession: async (id: string, key: string) => {
        closed.push(id + key);
      },
    },
  } as unknown as AgentCallOptions["api"];
  const call = new Call({ orgId: "o", agentId: "a", channelId: "c", api, language: "en" }, { turns: 0 });
  return { call, pending, leg, closed };
}

test("77439c7993: stop is terminal before, during and after negotiation, even if opening fails", async () => {
  for (const when of ["before", "during", "after"])
    for (const fail of [true, false]) {
      const { call, closed, pending, leg } = session();
      if (when === "before") await call.stop();
      const opening = call.start();
      void call.start();
      if (when === "during") await call.stop();
      if (fail && when !== "before") pending.reject(new Error("offline"));
      else pending.resolve(leg);
      await opening;
      await call.stop();
      const terminal = call.getState();
      call.event("session.started");
      call.event("session.output_transcript.delta", "late");
      call.toggleMic();
      await call.start();
      await call.stop();
      expect(call.getState()).toBe(terminal);
      expect(terminal.phase).toBe(fail && when === "after" ? "failed" : "ended");
      expect(call.opens).toBe(Number(when !== "before"));
      expect(closed).toEqual(fail || when === "before" ? ["release"] : ["release", "leg", "os"]);
    }
});

test("caption suffixes never start inside a Unicode character and reset at speaker changes", () => {
  forAll(array(tuple(bool, int(0, 225)), { min: 1 }), (parts) => {
    const { call } = session();
    try {
      let text = "",
        speaker: boolean | undefined;
      for (const [agent, n] of parts) {
        const delta = `🎤${"x".repeat(n)}`;
        text = (speaker === agent ? text : "") + delta;
        speaker = agent;
        call.event(agent ? "session.output_transcript.delta" : "session.input_transcript.delta", delta);
        const caption = call.getState().caption;
        const tail = Array.from(text).reverse();
        let expected = "";
        for (const char of tail) {
          if (expected.length + char.length > 220) break;
          expected = char + expected;
        }
        expect(caption).toEqual({ who: agent ? "agent" : "me", text: text.length > 220 ? `…${expected}` : text });
      }
      expect(call.getState().turns).toBe(parts.length);
    } finally {
      void call.stop();
    }
  });
});
