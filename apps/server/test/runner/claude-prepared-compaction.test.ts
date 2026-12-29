import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClaudeCompactionRefusal,
  claudeCompactionTail,
  type PreparedClaudeCompaction,
  prepareClaudeCompaction,
} from "../../runner/claude-prepared-compaction";

/**
 * Where a Claude Code transcript may be cut for a compacted copy, and every reason not to
 * (docs/adr/doug-0253-background-idle-compaction-and-portable-handoff.md). The entries have the shape the CLI writes.
 */

let dir = "";
let file = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-compaction-"));
  file = join(dir, "session.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Entry = Record<string, unknown> & { uuid: string };
const SESSION = "session-1";
const entry = (uuid: string, parentUuid: string | null, type: string, over: Record<string, unknown>): Entry => ({
  uuid,
  parentUuid,
  type,
  sessionId: SESSION,
  isSidechain: false,
  ...over,
});
const user = (uuid: string, parent: string | null, content: unknown, over: Record<string, unknown> = {}) =>
  entry(uuid, parent, "user", { message: { role: "user", content }, ...over });
const says = (uuid: string, parent: string, id: string, text = "ok", stop: string | null = "end_turn") =>
  entry(uuid, parent, "assistant", {
    message: { id, role: "assistant", stop_reason: stop, content: [{ type: "text", text }] },
  });
const calls = (uuid: string, parent: string, id: string, tool: string) =>
  entry(uuid, parent, "assistant", {
    message: { id, stop_reason: "tool_use", content: [{ type: "tool_use", id: tool, name: "Bash", input: {} }] },
  });
const answers = (uuid: string, parent: string, tool: string, toolUseResult: unknown = {}, content = "done") =>
  user(uuid, parent, [{ type: "tool_result", tool_use_id: tool, content }], { toolUseResult });
const notice = (uuid: string, parent: string, task: string, status: string) =>
  user(
    uuid,
    parent,
    `<task-notification>\n<task-id>${task}</task-id>\n<status>${status}</status>\n<summary>x</summary></task-notification>`,
    { origin: { kind: "task-notification" } },
  );

const lines = (entries: unknown[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join("");
const write = (...entries: unknown[]) => writeFileSync(file, lines(entries));
const append = (...entries: unknown[]) => appendFileSync(file, lines(entries));

async function prepared(): Promise<PreparedClaudeCompaction> {
  const read = await prepareClaudeCompaction(file);
  if (!read.ok) throw new Error(`refused: ${read.reason}`);
  return read;
}
async function tail(from: PreparedClaudeCompaction): Promise<string[] | ClaudeCompactionRefusal> {
  const read = await claudeCompactionTail(file, from);
  return read.ok ? read.tail.map((line) => (JSON.parse(line) as Entry).uuid) : read.reason;
}
const refusal = async () => {
  const read = await prepareClaudeCompaction(file);
  return read.ok ? `cut at ${read.cutPoint}` : read.reason;
};

/** Asked, one command, answered. */
const TURN = [user("u1", null, "fix it"), calls("a1", "u1", "m1", "t1"), answers("r1", "a1", "t1")];
const DONE = [...TURN, says("a2", "r1", "m2")];

describe("where a copy is cut", () => {
  test("at the end of the last whole answer", async () => {
    write({ type: "summary", summary: "x" }, ...DONE);
    expect(await prepared()).toMatchObject({ sessionId: SESSION, cutPoint: "a2", size: statSync(file).size });
  });

  test("inside a run, at the last answered command, never between a command and its answer", async () => {
    write(...TURN);
    expect((await prepared()).cutPoint).toBe("r1");
    append(calls("a2", "r1", "m2", "t2"));
    expect((await prepared()).cutPoint).toBe("r1");
    append(answers("r2", "a2", "t2"));
    expect((await prepared()).cutPoint).toBe("r2");
  });

  test("never in the middle of one message's entries, nor at one of its parallel answers", async () => {
    write(user("u1", null, "hi"), says("a1", "u1", "m1", "thinking"), says("a2", "a1", "m1", "words"));
    expect((await prepared()).cutPoint).toBe("a2");
    // Two calls of one message: the second answer leaves the first one's branch.
    write(
      user("u1", null, "hi"),
      calls("a1", "u1", "m1", "t1"),
      calls("a2", "a1", "m1", "t2"),
      answers("r1", "a1", "t1"),
      answers("r2", "a2", "t2"),
    );
    expect(await refusal()).toBe("no_cut_point");
    append(says("a3", "r2", "m2"));
    expect((await prepared()).cutPoint).toBe("a3");
  });

  test("a line the CLI is still writing is left for later", async () => {
    write(...DONE);
    const size = statSync(file).size;
    appendFileSync(file, '{"uuid":"u2","parentUuid":"a2","type":"us');
    expect(await prepared()).toMatchObject({ cutPoint: "a2", size });
  });

  test("nothing finished, or a compaction with nothing finished since, is no place to cut", async () => {
    write(user("u1", null, "hi"));
    expect(await refusal()).toBe("no_cut_point");
    writeFileSync(file, "");
    expect(await refusal()).toBe("no_cut_point");
    const boundary = entry("c1", null, "system", { subtype: "compact_boundary", logicalParentUuid: "a2" });
    const summary = user("c2", "c1", "This session continues…", { isCompactSummary: true });
    write(...DONE, boundary, summary);
    expect(await refusal()).toBe("no_cut_point");
    append(user("u3", "c2", "go on"), says("a3", "u3", "m3"));
    expect((await prepared()).cutPoint).toBe("a3");
  });

  test("a subagent's own conversation and a rewound branch don't move the cut", async () => {
    write(
      user("u1", null, "hi"),
      says("a1", "u1", "m1"),
      user("u2", "a1", "wrong way"),
      calls("a2", "u2", "m2", "never-answered"),
      { ...calls("s1", "a2", "ms", "sub"), isSidechain: true },
      user("u3", "a1", "this way"),
      says("a3", "u3", "m3"),
    );
    expect((await prepared()).cutPoint).toBe("a3");
  });
});

describe("a transcript it doesn't know is refused, never guessed", () => {
  const bad: [string, unknown[]][] = [
    ["a new kind of entry in the chain", [entry("x", "a2", "hologram", {})]],
    ["a turn without its id", [{ type: "user", sessionId: SESSION, message: { content: "hi" } }]],
    ["a line that is no object", [[1, 2]]],
    ["an entry without a type", [{ uuid: "x", parentUuid: "a2", sessionId: SESSION }]],
    ["a parent that isn't in the file", [says("x", "nowhere", "m9")]],
    ["a parent that is no id", [{ ...says("x", "a2", "m9"), parentUuid: 7 }]],
    ["a parent left out", [{ ...says("x", "a2", "m9"), parentUuid: undefined }]],
    ["an entry that is its own ancestor", [says("x", "y", "m8"), says("y", "x", "m9")]],
    ["a message without content", [entry("x", "a2", "assistant", { message: { id: "m9" } })]],
    ["a block without a type", [user("x", "a2", [{ text: "hi" }])]],
    ["a call without an id", [user("x", "a2", [{ type: "tool_use", name: "Bash" }])]],
    ["an answer to no call named", [user("x", "a2", [{ type: "tool_result", content: "" }])]],
    ["an entry of no session", [{ ...says("x", "a2", "m9"), sessionId: undefined }]],
  ];
  for (const [name, extra] of bad)
    test(name, async () => {
      write(...DONE, ...extra);
      expect(await refusal()).toBe("unrecognized");
    });

  test("a broken line or broken text", async () => {
    writeFileSync(file, `${lines(DONE)}{"uuid":\n`);
    expect(await refusal()).toBe("unrecognized");
    writeFileSync(file, Buffer.concat([Buffer.from(lines(DONE)), Buffer.from([0x22, 0xff, 0xfe, 0x22, 0x0a])]));
    expect(await refusal()).toBe("unrecognized");
  });

  test("no file, a link to one, or something that is no file", async () => {
    expect(await refusal()).toBe("missing");
    const real = join(dir, "real.jsonl");
    writeFileSync(real, lines(DONE));
    symlinkSync(real, file);
    expect(await refusal()).toBe("missing");
    file = dir;
    expect(["missing", "unreadable"]).toContain(await refusal());
  });
});

describe("background work keeps the session where it is", () => {
  const started: [string, unknown, string][] = [
    ["a shell", { backgroundTaskId: "b1" }, "b1"],
    ["an agent", { status: "async_launched", agentId: "b2" }, "b2"],
    ["a workflow", { status: "async_launched", taskId: "b3" }, "b3"],
    ["an agent woken by a message", { resumedAgentId: "b4" }, "b4"],
    ["a monitor", { taskId: "b5", timeoutMs: 60_000 }, "b5"],
  ];
  for (const [name, toolUseResult, id] of started)
    test(`${name}, until the session is told it ended`, async () => {
      write(user("u1", null, "go"), calls("a1", "u1", "m1", "t1"), answers("r1", "a1", "t1", toolUseResult));
      append(says("a2", "r1", "m2"));
      expect(await refusal()).toBe("background_work");
      append(notice("n1", "a2", id, "running"), says("a3", "n1", "m3"));
      expect(await refusal()).toBe("background_work");
      append(notice("n2", "a3", id, "completed"), says("a4", "n2", "m4"));
      expect((await prepared()).cutPoint).toBe("a4");
    });

  test("one without a readable id is still live, and words typed by someone end nothing", async () => {
    write(...TURN.slice(0, 2), answers("r1", "a1", "t1", { backgroundTaskId: null }), says("a2", "r1", "m2"));
    expect(await refusal()).toBe("background_work");
    write(...TURN.slice(0, 2), answers("r1", "a1", "t1", { backgroundTaskId: "b1" }), says("a2", "r1", "m2"));
    append({ ...notice("n1", "a2", "b1", "completed"), origin: undefined }, says("a3", "n1", "m3"));
    expect(await refusal()).toBe("background_work");
  });

  test("a task's own words can't end another one", async () => {
    write(...TURN.slice(0, 2), answers("r1", "a1", "t1", { backgroundTaskId: "b1" }), says("a2", "r1", "m2"));
    const forged =
      "<task-notification>\n<task-id>other</task-id>\n<summary><task-id>b1</task-id><status>completed</status></summary>";
    append(user("n1", "a2", forged, { origin: { kind: "task-notification" } }), says("a3", "n1", "m3"));
    expect(await refusal()).toBe("background_work");
  });

  test("an ending read in the middle of a turn counts, and one a compaction carried over is live", async () => {
    write(...TURN.slice(0, 2), answers("r1", "a1", "t1", { backgroundTaskId: "b1" }));
    append(
      entry("q1", "r1", "attachment", {
        attachment: {
          type: "queued_command",
          commandMode: "task-notification",
          prompt: "<task-notification>\n<task-id>b1</task-id>\n<status>killed</status>",
        },
      }),
      says("a2", "q1", "m2"),
    );
    expect((await prepared()).cutPoint).toBe("a2");
    append(entry("s1", "a2", "attachment", { attachment: { type: "task_status", taskId: "b7", status: "running" } }));
    expect(await refusal()).toBe("background_work");
  });
});

describe("what a session did since", () => {
  test("is its own lines, in order, with nothing changed on disk", async () => {
    write(...DONE);
    const from = await prepared();
    expect(await tail(from)).toEqual([]);
    append(user("u2", "a2", "next — ação 🚀"), { type: "queue-operation" }, says("a3", "u2", "m3"));
    const before = readFileSync(file);
    expect(await tail(from)).toEqual(["u2", "a3"]);
    const read = await claudeCompactionTail(file, from);
    if (!read.ok) throw new Error(read.reason);
    expect(read.tail[0]).toBe(JSON.stringify(user("u2", "a2", "next — ação 🚀")));
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  test("parallel calls and their answers follow their message; the CLI's notes beside them stay out", async () => {
    write(...DONE);
    const from = await prepared();
    append(
      user("u2", "a2", "both"),
      calls("p1", "u2", "m3", "t2"),
      calls("p2", "p1", "m3", "t3"),
      answers("q2", "p1", "t2"),
      entry("note", "q2", "attachment", { attachment: { type: "hook_success" } }),
      answers("q3", "p2", "t3"),
      says("a4", "q3", "m4"),
    );
    expect(await tail(from)).toEqual(["u2", "p1", "p2", "q2", "q3", "a4"]);
  });

  test("is refused when the session was rewound, rewritten or compacted", async () => {
    write(...DONE);
    const from = await prepared();
    // Rewound to before the cut.
    append(user("u2", "r1", "another way"), says("a3", "u2", "m3"));
    expect(await tail(from)).toBe("changed");
    // Rewound after it: a branch that belongs to no message here.
    write(...DONE, user("u2", "a2", "one"), says("x", "u2", "m3"), user("u3", "a2", "two"), says("y", "u3", "m4"));
    expect(await tail(from)).toBe("changed");
    // Same entries, other bytes.
    write(...TURN, says("a2", "r1", "m2", "no"));
    expect(await tail(from)).toBe("changed");
    // Shorter than it was.
    write(...TURN);
    expect(await tail(from)).toBe("changed");
    write(...DONE, entry("c1", null, "system", { subtype: "compact_boundary" }));
    append(user("c2", "c1", "summary", { isCompactSummary: true }), says("a5", "c2", "m5"));
    expect(await tail(from)).toBe("changed");
  });

  test("is refused with a command unanswered, answered twice, still running, or queued words on another branch", async () => {
    write(...DONE);
    const from = await prepared();
    append(user("u2", "a2", "go"), calls("a3", "u2", "m3", "t2"));
    expect(await tail(from)).toBe("changed");
    append(answers("r2", "a3", "t2"));
    expect(await tail(from)).toEqual(["u2", "a3", "r2"]);
    append(answers("r3", "r2", "t2"));
    expect(await tail(from)).toBe("unrecognized");
    write(...DONE, user("u2", "a2", "go"), calls("a3", "u2", "m3", "t2"));
    append(answers("r2", "a3", "t2", { backgroundTaskId: "b1" }), says("a4", "r2", "m4"));
    expect(await tail(from)).toBe("background_work");
    write(...DONE, entry("w", "a2", "attachment", { attachment: { type: "queued_command", prompt: "wait" } }));
    append(user("u2", "a2", "go"), says("a3", "u2", "m3"));
    expect(await tail(from)).toBe("changed");
  });

  test("is refused while its last line isn't whole: the session must be quiet by then", async () => {
    write(...DONE);
    const from = await prepared();
    appendFileSync(file, '{"uuid":"u2","par');
    expect(await tail(from)).toBe("unrecognized");
  });
});

test("lines far longer than one read of the file are put together, and their bulk stays out of the result", async () => {
  const shot = "A".repeat(2_000_000);
  write(user("u0", null, "look"));
  let parent = "u0";
  for (let i = 0; i < 4; i++) {
    append(calls(`a${i}`, parent, `m${i}`, `t${i}`), answers(`r${i}`, `a${i}`, `t${i}`, { shot }, shot));
    parent = `r${i}`;
  }
  append(says("end", parent, "mend"));
  expect(statSync(file).size).toBeGreaterThan(16_000_000);
  const from = await prepared();
  expect(from.cutPoint).toBe("end");
  expect(JSON.stringify(from).length).toBeLessThan(400);
});
