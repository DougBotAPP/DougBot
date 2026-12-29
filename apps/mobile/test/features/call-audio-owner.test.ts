import { describe, expect, mock, test } from "bun:test";

/**
 * A call stopped while its microphone was still opening never gives back the audio another call holds by then. In the
 * car (docs/adr/doug-0130-carplay-voice.md) leaving and coming back fast starts a call while the last one opens, and the
 * last one cut the new one's sound and said no call was on.
 */

const log: string[] = [];
const opening: ((stream: unknown) => void)[] = [];

function stream(name: string) {
  const track = { enabled: true, stop: () => log.push(`${name}:track-stop`) };
  return { track, getAudioTracks: () => [track], getTracks: () => [track], release: () => log.push(`${name}:release`) };
}

mock.module("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  mediaDevices: { getUserMedia: () => new Promise((done) => opening.push(done)) },
}));
mock.module("../../src/features/call/route", () => ({
  startCallAudio: () => log.push("audio:start"),
  stopCallAudio: () => log.push("audio:stop"),
  setCallRoute: () => {},
}));
mock.module("../../src/features/call/leg", () => ({
  PhoneLeg: { open: () => new Promise(() => {}) },
}));

const { PhoneAgentCall } = await import("../../src/features/call/phone-agent-call");
const { callActive } = await import("../../src/features/call/active");

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function newCall() {
  return new PhoneAgentCall({
    api: {} as never,
    orgId: "o",
    agentId: "a",
    channelId: "c",
    language: "pt-BR",
  } as ConstructorParameters<typeof PhoneAgentCall>[0]);
}

describe("the phone's call audio has one owner", () => {
  test("a call stopped while its microphone opens leaves the next call's audio alone", async () => {
    const old = newCall();
    void old.start();
    await settle();
    await old.stop();
    const next = newCall();
    void next.start();
    await settle();
    const nextMic = stream("next");
    opening[1]?.(nextMic);
    await settle();
    expect(callActive.get()).toBe(true);
    log.length = 0;
    // The old microphone opens only now: it is closed, and nothing of the new call's changes.
    opening[0]?.(stream("old"));
    await settle();
    expect(log).toEqual(["old:track-stop", "old:release"]);
    expect(callActive.get()).toBe(true);
    await next.stop();
    expect(log).toContain("audio:stop");
    expect(callActive.get()).toBe(false);
  });

  test("muted before the microphone was there, it opens muted", async () => {
    const call = newCall();
    void call.start();
    await settle();
    call.setMic(false);
    const mic = stream("m");
    opening.at(-1)?.(mic);
    await settle();
    expect(mic.track.enabled).toBe(false);
    expect(call.getState().micOn).toBe(false);
    await call.stop();
  });
});
