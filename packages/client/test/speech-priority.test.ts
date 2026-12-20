import { expect, test } from "bun:test";
import { SpeechPriority, SpeechWait } from "../browser/voice/speech-priority";

test("the wait indicator needs a speech event and continuous silence, then clears on speech or a reply", () => {
  const wait = new SpeechWait();
  for (let time = 0; time <= 1000; time += 32) expect(wait.sample(time, 0, 0)).toBeUndefined();
  wait.start();
  for (let time = 1000; time < 2000; time += 32) expect(wait.sample(time, 0.3, 0)).toBeUndefined();
  for (let time = 2000; time < 2480; time += 32) expect(wait.sample(time, 0.01, 0)).toBeUndefined();
  expect(wait.sample(2480, 0, 0)).toBe("waiting");
  expect(wait.sample(2512, 0.16, 0)).toBeUndefined();
  for (let time = 2544; time < 6544; time += 32) wait.sample(time, 0, 0);
  expect(wait.sample(6544, 0, 0)).toBe("slow");
  expect(wait.sample(6576, 0, 0.3)).toBeUndefined();
  for (let time = 6608; time < 7500; time += 32) expect(wait.sample(time, 0, 0)).toBeUndefined();
});

test("wait state expires and cannot survive mute, an interrupted sample stream, or a new turn", () => {
  const wait = new SpeechWait();
  wait.start();
  wait.sample(0, 0, 0);
  expect(wait.sample(640, 0, 0)).toBeUndefined();
  for (let time = 672; time < 15640; time += 32) wait.sample(time, 0, 0);
  expect(wait.sample(15640, 0, 0)).toBeUndefined();
  wait.start();
  for (let time = 16000; time < 16640; time += 32) wait.sample(time, 0, 0);
  expect(wait.sample(16640, 0, 0)).toBe("waiting");
  wait.start();
  expect(wait.sample(16672, 0, 0)).toBeUndefined();
  wait.finish();
  for (let time = 16704; time < 17500; time += 32) expect(wait.sample(time, 0, 0)).toBeUndefined();
});

test("the microphone takes priority after sustained overlapping speech and releases over a short pause", () => {
  const gate = new SpeechPriority();
  expect(gate.sample(0, 0.48, 0.6)).toBe(false);
  expect(gate.sample(32, 0.48, 0.6)).toBe(true);
  expect(gate.sample(64, 0.48, 0.6)).toBe(true);
  for (const time of [96, 128, 160, 192, 224, 256]) expect(gate.sample(time, 0, 0.6)).toBe(true);
  expect(gate.sample(288, 0, 0.6)).toBe(false);
});

test("the microphone alone, background noise, an isolated tap and a quiet echo never duck the call", () => {
  const gate = new SpeechPriority();
  for (let time = 0; time < 3200; time += 32) expect(gate.sample(time, 0.13, 0)).toBe(false);
  for (let time = 3200; time < 4200; time += 32) expect(gate.sample(time, time === 3424 ? 1 : 0.13, 0.7)).toBe(false);
  const echo = new SpeechPriority();
  for (let time = 0; time < 400; time += 32) expect(echo.sample(time, 0.15, 1)).toBe(false);
});

test("a short syllable still registers when followed by silence", () => {
  const gate = new SpeechPriority();
  expect(gate.sample(3663, 0, 0.09)).toBe(false);
  expect(gate.sample(3695, 0.24, 0.35)).toBe(false);
  expect(gate.sample(3727, 0.58, 0.64)).toBe(true);
  expect(gate.sample(3762, 0, 0.87)).toBe(true);
});

test("a suspended callback does not treat the gap as sustained speech", () => {
  const gate = new SpeechPriority();
  expect(gate.sample(0, 0.5, 0.8)).toBe(false);
  expect(gate.sample(400, 0.5, 0.8)).toBe(false);
  expect(gate.sample(468, 0.5, 0.8)).toBe(true);
  expect(gate.sample(900, 0, 0)).toBe(false);
});
