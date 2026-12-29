import { expect, mock, spyOn, test } from "bun:test";
import type { ApiClient, LiveVoiceRoom } from "@dougbot/client";
import type { PhoneLeg as Leg, LegHandlers } from "../../src/features/call/leg";

mock.module("react-native-webrtc", () => ({ MediaStream: class {}, RTCPeerConnection: class {}, mediaDevices: {} }));
mock.module("../../src/features/call/route", () => ({ setCallRoute() {}, startCallAudio() {}, stopCallAudio() {} }));
const { PhoneLeg } = await import("../../src/features/call/leg");
const { PhoneRoom } = await import("../../src/features/call/phone-room");

class Call extends PhoneRoom {
  members(agentIds: string[], hostUserId = "me") {
    return this.applyRoom({
      id: "r",
      hostUserId,
      channelId: "c",
      agentIds,
      status: "live",
      people: [],
      lines: [],
      topic: null,
      startedAt: "",
      endedAt: null,
      reportMessageId: null,
    } satisfies LiveVoiceRoom);
  }
  finish() {
    return this.closeVoices();
  }
}

test("22bb2e1a38: only the current phone host can finish invitations and accept events from its own connections", async () => {
  for (const handover of [true, false]) {
    const handlers: LegHandlers[] = [];
    const spy = spyOn(PhoneLeg, "open").mockImplementation(async (_track, _start, h) => {
      handlers.push(h);
      return { hear() {}, note() {}, instruct() {}, close: async () => {} } as unknown as Leg;
    });
    const api = { liveVoice: { floor: async () => {}, lines: async () => {} } } as unknown as ApiClient;
    const call = new Call({
      api,
      orgId: "o",
      channelId: "c",
      me: "me",
      agents: ["a", "b", "c"].map((id) => ({ id, name: id, handle: id })),
      connection: null,
      language: "en",
      personName: () => undefined,
    });
    Object.assign(call, { mic: { getAudioTracks: () => [{}] } });
    try {
      await call.members(["a", "b"]);
      const first = call.members(["b", "c"]);
      const second = call.members(["a", "b"], handover ? "other" : "me");
      await Promise.all([first, second]);
      expect(handlers).toHaveLength(handover ? 2 : 3);
      if (handover) await call.members(["a", "b"]);
      call.give("a");
      handlers[0]?.closed?.("old");
      handlers[0]?.event?.({ type: "session.output_transcript.delta", delta: "stale" });
      expect(call.getState().agentVoices).toEqual({ a: "live", b: "live" });
      expect(call.getState().holder).toBe("a");
      expect(call.getState().captions).toEqual([]);
    } finally {
      spy.mockRestore();
      await call.finish();
    }
  }
});
