import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createWindowsHitWorker } from "../../electron/main/windows-hit";

const script = `
const line = Buffer.from(JSON.stringify({app:"Agenda",label:"Ação 🚀",rect:{x:0,y:0,width:30,height:30}})+"\\r\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", data => {
  const action = Number(data.split(" ")[0]);
  if (action === 1) {
    const offset = line.indexOf("🚀") + 1;
    process.stdout.write(line.subarray(0,offset));
    setTimeout(() => process.stdout.write(line.subarray(offset)), 15);
  } else if (action === 2) {
    return;
  } else if (action === 3) {
    process.stdout.write(Buffer.concat([line,line]));
  } else if (action === 4) {
    process.stdout.write("x".repeat(150000));
  } else if (action === 5) {
    setTimeout(() => process.stdout.write(line), 420);
  } else {
    process.stdout.write("null\\r\\n");
  }
});
`;

describe("Windows pointer worker transport", () => {
  let launches = 0;
  const worker = createWindowsHitWorker(() => {
    launches++;
    return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
  });

  afterEach(() => {
    worker.dispose();
    launches = 0;
  });

  test("a slow first read can finish loading but cannot supply a later selection", async () => {
    expect(await worker.hit(5, 0, 100)).toBeNull();
    expect(await worker.hit(1, 0, 100)).toBeNull();
    await Bun.sleep(240);
    expect(await worker.hit(0, 0, 100)).toBeNull();
    expect(await worker.hit(1, 0, 100)).toMatchObject({ label: "Ação 🚀" });
    expect(launches).toBe(1);
  });

  test("a split UTF-8 character survives and parallel requests cannot consume the response", async () => {
    worker.prepare();
    const first = worker.hit(1, 0, 100);
    expect(await worker.hit(0, 0, 100)).toBeNull();
    expect(await first).toMatchObject({ label: "Ação 🚀" });
    expect(await worker.hit(0, 0, 100)).toBeNull();
    expect(launches).toBe(1);
  });

  for (const [action, reason] of [
    [2, "stalled"],
    [3, "duplicate"],
    [4, "oversized"],
  ] as const) {
    test(`replaces a warm worker before the next selection if the response is ${reason}`, async () => {
      expect(await worker.hit(1, 0, 100)).toMatchObject({ app: "Agenda" });
      expect(await worker.hit(action, 0, 100)).toBeNull();
      expect(await worker.hit(1, 0, 100)).toMatchObject({ label: "Ação 🚀" });
      expect(launches).toBe(2);
    });
  }
});
