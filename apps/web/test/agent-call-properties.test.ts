import { expect, test } from "bun:test";
import type { ApiClient } from "@dougbot/client";
import { AgentCall } from "../src/live-voice/agent-call";

const options = { agentId: "agent", orgId: "org", channelId: "channel", language: "en" };
const sessionId = "session";
function opening(liveVoice: Partial<ApiClient["liveVoice"]>) {
  return new AgentCall({ ...options, api: { liveVoice } as ApiClient });
}
function callWith(liveVoice: Partial<ApiClient["liveVoice"]>) {
  const call = opening(liveVoice);
  const controller = call as unknown as { state: { sessionId: string }; onEvent(e: Record<string, unknown>): void };
  controller.state.sessionId = sessionId;
  return { call, event: (e: Record<string, unknown>) => controller.onEvent({ sessionId, ...e }) };
}

test("4b07d6722b: each pending clear rolls back only its own file, with matching, foreign and missing replacements", async () => {
  const work = { agentId: options.agentId, fileId: "first", kind: "slides" as const };
  for (const fileId of ["first", "next", null]) {
    for (const scope of ["self", "other session", "other agent", "no event"]) {
      if (!fileId && scope === "other agent") continue;
      for (const fail of [false, true]) {
        const pending = Promise.withResolvers<void>();
        const { call, event } = callWith({ clearSessionStage: () => pending.promise });
        event({ type: "live.stage", work });
        const clear = call.clearStage();
        expect(call.getState().stageWork).toBeNull();
        const next = fileId ? { ...work, fileId, agentId: scope === "other agent" ? "other" : options.agentId } : null;
        if (scope !== "no event")
          event({ type: "live.stage", sessionId: scope === "other session" ? "other" : sessionId, work: next });
        if (fail) pending.reject(new Error("offline"));
        else pending.resolve();
        await clear;
        expect(call.getState().stageWork).toEqual(scope === "self" ? next : fail ? work : null);
      }
    }
  }
});

test("ca2f141bc0: all reply orders for three optimistic screen toggles preserve the latest surviving intent", async () => {
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ]) {
    for (let bits = 0; bits < 64; bits++) {
      const pending = Array.from(order, () => Promise.withResolvers<{ screenOn: boolean }>());
      let sent = 0;
      const { call, event } = callWith({ setSessionScreen: () => pending[sent++]?.promise ?? Promise.reject() });
      const intent = [0, 1, 2].map((i) => Boolean(bits & (1 << i)));
      const requests = intent.map((on) => call.setScreen(on));
      event({ type: "live.screen", agentId: "other", on: !intent[2] });
      event({ type: "live.screen", agentId: options.agentId, sessionId: "other", on: !intent[2] });
      const refused = new Set<number>();
      for (const i of order) {
        if (bits & (8 << i)) {
          refused.add(i);
          pending[i]?.reject(new Error("offline"));
        } else pending[i]?.resolve({ screenOn: !!intent[i] });
        await requests[i];
        expect(call.getState().screenOn).toBe(intent.filter((_, idx) => !refused.has(idx)).at(-1) ?? false);
      }
    }
  }
});

test("a matching screen event takes precedence over an earlier response or rollback", async () => {
  for (const initial of [true, false])
    for (const fail of [true, false]) {
      const pending = Promise.withResolvers<{ screenOn: boolean }>();
      const { call, event } = callWith({ setSessionScreen: () => pending.promise });
      const screen = (on: boolean) => event({ type: "live.screen", agentId: options.agentId, on });
      screen(initial);
      const request = call.setScreen(!initial);
      screen(fail ? !initial : initial);
      if (fail) pending.reject(new Error("offline"));
      else pending.resolve({ screenOn: !initial });
      await request;
      expect(call.getState().screenOn).toBe(fail ? !initial : initial);
    }
});

function install(target: object, key: string, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true });
  return () => {
    if (old) Object.defineProperty(target, key, old);
    else Reflect.deleteProperty(target, key);
  };
}

test("77439c7993: mute before permission and a hangup during permission both survive late microphone results", async () => {
  const restore = [
    install(
      globalThis,
      "AudioContext",
      class {
        close() {
          return Promise.resolve();
        }
        createAnalyser() {
          return {};
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
      },
    ),
    install(globalThis, "cancelAnimationFrame", () => {}),
  ];
  try {
    for (const stop of [false, true])
      for (const toggles of [0, 1, 2, 3]) {
        const permission = Promise.withResolvers<unknown>();
        const reset = install(navigator, "mediaDevices", { getUserMedia: () => permission.promise });
        let stops = 0;
        const track = { enabled: true, stop: () => stops++ };
        const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
        const negotiation = Promise.withResolvers<never>();
        const call = opening({ startVoice: () => negotiation.promise });
        const start = call.start();
        try {
          for (let i = 0; i < toggles; i++) call.toggleMic();
          if (stop) await call.stop();
          permission.resolve(stream);
          await Promise.resolve();
          await Promise.resolve();
          if (!stop) expect(track.enabled).toBe(toggles % 2 === 0);
          else expect(stops).toBe(1);
        } finally {
          reset();
          negotiation.reject(new Error("offline"));
          await start;
          await call.stop();
        }
        expect(call.getState().phase).toBe(stop ? "ended" : "failed");
        expect(stops).toBe(1);
      }
  } finally {
    for (const undo of restore.reverse()) undo();
  }
});
