import { expect, test } from "bun:test";
import { LocalMicrophone } from "../browser/voice/local-input";

test("no remote audio during handover and only receipts after a click", async () => {
  const sent: string[] = [];
  const mic = new LocalMicrophone(
    "id",
    (_type, text) => sent.push(text),
    () => {},
  );
  const frame = new ArrayBuffer(960);
  mic.start(
    "pcmanfm",
    async ({ operation }) => (operation === "audio" ? { kind: "click", text: "clique" } : true),
    () => sent.push("failed"),
  );
  expect(mic.frame(frame)).toBe(true);
  await Bun.sleep(1);
  expect(sent).toEqual(["pcmanfm"]);
  mic.acknowledge(true);
  mic.frame(frame);
  await Bun.sleep(1);
  expect(sent).toEqual(["pcmanfm", "click"]);
  mic.frame(frame);
  mic.stop();
  await Bun.sleep(1);
  expect(sent).toEqual(["pcmanfm", "click", ""]);
  expect(mic.frame(frame)).toBe(false);
});
test("a stalled IPC aborts instead of skipping a correction", async () => {
  let failed = false;
  const mic = new LocalMicrophone(
    "id",
    () => {},
    () => {},
  );
  mic.start(
    "app",
    async ({ operation }) => (operation === "audio" ? new Promise<true>(() => {}) : true),
    () => {
      failed = true;
    },
  );
  await Bun.sleep(1);
  mic.acknowledge(true);
  for (let i = 0; i < 9; i++) mic.frame(new ArrayBuffer(960));
  expect(failed).toBe(true);
  expect(mic.routing).toBe(false);
});

test("Mac control preserves a command spoken while local recognition starts, and never replays to both paths", async () => {
  const cloud: number[] = [];
  const sends: string[] = [];
  const frame = (value: number) => new Uint8Array(960).fill(value).buffer;
  const mic = new LocalMicrophone(
    "id",
    (type, content) => sends.push(`${type} ${content}`),
    () => {},
    (data) => cloud.push(new Uint8Array(data)[0] ?? 0),
  );
  mic.start(
    "@mac-desktop",
    async () => null,
    () => {
      throw new Error("failed");
    },
    true,
  );
  mic.frame(frame(1));
  mic.frame(frame(2));
  await Bun.sleep(2);
  expect(cloud).toEqual([1, 2]);
  const local: number[] = [];
  mic.start(
    "@mac-desktop",
    async ({ pcm }) => {
      if (!pcm) return true;
      const value = atob(pcm).charCodeAt(0);
      local.push(value);
      return { kind: value === 7 ? "utterance" : "partial", text: "Leia o último e-mail" };
    },
    () => {
      throw new Error("failed");
    },
    true,
  );
  mic.frame(frame(5));
  mic.frame(frame(6));
  await Bun.sleep(1);
  mic.acknowledge(true);
  mic.frame(frame(7));
  await Bun.sleep(2);
  expect(local).toEqual([5, 6, 7]);
  expect(sends).toEqual(["session.pointer.local @mac-desktop", "session.pointer.utterance Leia o último e-mail"]);
  expect(cloud).toEqual([1, 2]);
  mic.stop();
});

test("Mac device-only mode streams immediately without relay and fails closed if dictation is absent", async () => {
  for (const available of [true, false]) {
    const events: string[] = [];
    const mic = new LocalMicrophone(
      "mac",
      (type) => events.push(type),
      () => {},
      () => events.push("cloud"),
      true,
    );
    mic.start(
      "@mac-desktop",
      async ({ operation }) => {
        events.push(operation);
        return available ? true : null;
      },
      () => events.push("unavailable"),
      true,
    );
    mic.frame(new ArrayBuffer(960));
    await Bun.sleep(1);
    expect(events).toEqual(available ? ["start", "audio"] : ["start", "stop", "unavailable"]);
    mic.stop();
  }
});
