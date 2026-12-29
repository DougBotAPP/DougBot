import { expect, test } from "bun:test";
import {
  CLI_MCP_DIFF_FIELDS,
  cliInstallsOn,
  PHONE_VIEW,
  parseBrainEvent,
  parseCliMcpSnapshot,
  parseHolds,
  parseMachineDisks,
  parseMissionLand,
  parseMissionWorktreeEnsured,
  parseRunnerFrame,
  parseRunnerTask,
  parseServerFrame,
  parseStreamControl,
} from "../src/machine-protocol";

const task = { taskId: "a", agentId: "b", startedAt: "now", status: "done" } as const;
const disk = { name: "data", path: "/data", sizeGb: 100, freeGb: 3 };
const id = "0193f6b4-1111-7000-8000-000000000001";
const hello = { type: "hello", token: "fixture", version: "1", protocol: 92 };
function guarded(prefix: unknown[]) {
  return Object.defineProperty(prefix, prefix.length, {
    get() {
      throw Error("Read discarded suffix");
    },
  });
}

test("wire lists preserve valid values, including repeated and empty strings, in arrival order", () => {
  expect(parseRunnerTask(task)).not.toHaveProperty("files");
  const values = [null, 42, "", "a", "b", "é".repeat(1001), {}, false];
  for (let n = 0; n <= 320; n++) {
    const items = Array.from({ length: n }, (_, i) => values[(n + i * 3) % values.length]);
    const strings = items.filter((x): x is string => typeof x === "string");
    const expected = (n: number, length: number) => strings.slice(0, n).map((x) => x.slice(0, length));
    expect(parseRunnerTask({ ...task, files: items })?.files).toEqual(expected(50, 300));
    expect(parseMissionWorktreeEnsured({ path: "/", branch: "b", created: false, copied: items })?.copied).toEqual(
      expected(100, 300),
    );
    expect(parseMissionLand({ land: { state: "conflict", files: items } })?.files).toEqual(expected(50, 1000));
    expect(parseBrainEvent({ type: "steer_read", uuids: items })).toEqual(
      strings.length ? { type: "steer_read", uuids: expected(80, 64) } : null,
    );
  }
});

test("bounded decoding stops at the last accepted entry and reads task files only once", () => {
  for (const gaps of [0, 1, 24, 500]) {
    const prefix = Array(gaps).fill(null);
    const full = (n: number, v: unknown) => guarded([...prefix, ...Array(n).fill(v)]);
    let reads = 0;
    const files = full(50, "");
    Object.defineProperty(files, gaps, {
      get() {
        reads++;
        return "";
      },
    });
    expect(parseRunnerTask({ ...task, files })?.files).toHaveLength(50);
    expect(reads).toBe(1);
    expect(
      parseMissionWorktreeEnsured({ path: "/", branch: "b", created: true, copied: full(100, "a") })?.copied,
    ).toHaveLength(100);
    expect(parseMissionLand({ land: { state: "conflict", files: full(50, "a") } })?.files).toHaveLength(50);
    expect(parseBrainEvent({ type: "steer_read", uuids: full(80, "a") })).toMatchObject({ uuids: Array(80).fill("a") });
    expect(parseMachineDisks(full(24, disk))).toEqual(Array(24).fill(disk));
    expect(parseHolds({ live: full(500, id) }).live).toHaveLength(500);
  }
});

test("fb8cc7891d: hello caps live holds and disks by survivors, ended holds and tasks by position", () => {
  for (const gaps of [0, 1, 24, 199, 200, 499, 500, 501]) {
    const prefix = Array(gaps).fill(null);
    const ended = { id, reason: "expired" } as const;
    const disks = Array.from({ length: 28 }, (_, i) => ({ ...disk, name: String(i) }));
    const frame = parseRunnerFrame(
      JSON.stringify({
        ...hello,
        holds: { live: [...prefix, id], ended: [...prefix, ended] },
        tasks: [...prefix, task],
        disks: [...prefix, { ...disk, path: "relative" }, ...disks],
      }),
    );
    expect(frame?.type === "hello" && frame.holds).toEqual({ live: [id], ended: gaps < 500 ? [ended] : [] });
    expect(frame?.type === "hello" && frame.tasks).toEqual(gaps < 200 ? [task] : []);
    expect(frame?.type === "hello" && frame.disks).toEqual(disks.slice(0, 24));
  }
});

test("b603dd1427: reject out-of-day times before rounding each independent sample", () => {
  const times = [undefined, "1", NaN, Infinity, -0.1, 0, 0.5, 86399999.9, 86400000, 86400000.1];
  for (const warm of [true, false, 1, null])
    for (const initMs of times)
      for (const firstEventMs of times) {
        const event = parseBrainEvent({ type: "done", text: "", timings: { warm, initMs, firstEventMs } });
        const expected: Record<string, unknown> = { warm };
        for (const [key, value] of Object.entries({ initMs, firstEventMs })) {
          if (typeof value === "number" && value >= 0 && value <= 86400000) expected[key] = Math.round(value);
        }
        expect<unknown>(event).toEqual(
          typeof warm === "boolean" ? { type: "done", text: "", timings: expected } : { type: "done", text: "" },
        );
      }
});

test("9b4dfcc31f: legacy pin frames survive decoding without admitting unknown frame types", () => {
  for (const type of ["clis.pins", "ping", "clis.pin", "constructor", "__proto__", ""])
    for (const pins of [null, {}, [], { codex: "1" }]) {
      const frame = { type, pins };
      expect<unknown>(parseServerFrame(JSON.stringify(frame))).toEqual(
        type === "clis.pins" || type === "ping" ? frame : null,
      );
    }
});

test("829853c296: only text can exceed 200 encoded characters, with separate decoded and wire limits", () => {
  const cap = PHONE_VIEW.text * 6 + 100;
  for (const frame of [
    { type: "ack" },
    { type: "exit", code: 0 },
    { type: "tap", x: 0, y: 1 },
    { type: "mode", mode: "control" },
  ] as const) {
    for (const n of [199, 200, 201, cap])
      expect(parseStreamControl(JSON.stringify(frame).padEnd(n))).toEqual(n <= 200 ? frame : null);
  }
  for (const ch of ["a", "\u0001", '"', "\\"])
    for (const n of [0, 1, PHONE_VIEW.text, PHONE_VIEW.text + 1])
      for (const length of [201, cap, cap + 1]) {
        const frame = { type: "text", text: ch.repeat(n) } as const;
        const raw = JSON.stringify(frame).padEnd(length);
        expect(parseStreamControl(raw)).toEqual(n > 0 && n <= PHONE_VIEW.text && raw.length <= cap ? frame : null);
      }
});

test("6031cd03d9: CLI installation is gated by protocol, host system and mode", () => {
  for (const protocol of Array.from({ length: 100 }, (_, i) => i))
    for (const os of ["windows", "linux", "darwin"])
      for (const system of [true, false]) {
        const expected: ReturnType<typeof cliInstallsOn> = [];
        if (protocol >= (system ? 86 : 66)) {
          expected.push("claude");
          if (os !== "windows") expected.push("codex");
          if (protocol >= (os === "windows" ? 91 : 86)) expected.push("opencode");
          if (protocol >= 86 && os !== "windows") expected.push("antigravity");
        }
        expect(cliInstallsOn({ protocol, os, system })).toEqual(expected);
      }
});

test("7e65021636: divergence summaries cap distinct validated names without losing first-seen order", () => {
  for (const n of [0, 1, 49, 50, 51, 100]) {
    const expected = Array.from({ length: Math.min(n, 50) }, (_, i) => `KEY${i}`);
    const names = expected.flatMap((x) => [null, "bad value", x, x]);
    const keys = n >= 50 ? guarded(names) : names;
    const engines = ["opencode", "claude", "codex"];
    const config = { transport: "http", headerKeys: keys, envKeys: keys };
    const diff = {
      name: "example",
      engines: guarded(["unknown", "opencode", ...engines]),
      fields: guarded(["other", "transport", ...CLI_MCP_DIFF_FIELDS]),
      byEngine: Object.fromEntries(engines.map((x) => [x, config])),
      diffEnvKeys: keys,
      diffHeaderKeys: keys,
    };
    const result = parseCliMcpSnapshot({ supported: true, divergences: [diff] })?.divergences?.[0];
    expect(result?.engines).toEqual(["opencode", "claude", "codex"]);
    expect(result?.fields).toEqual([...CLI_MCP_DIFF_FIELDS]);
    expect(result?.diffEnvKeys ?? []).toEqual(expected);
    expect(result?.diffHeaderKeys ?? []).toEqual(expected);
    expect(result?.byEngine.codex?.envKeys).toEqual(expected);
    expect(result?.byEngine.claude?.headerKeys).toEqual(expected);
  }
});
