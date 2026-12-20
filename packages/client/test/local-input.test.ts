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
