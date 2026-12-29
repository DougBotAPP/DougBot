import { expect, test } from "bun:test";
import { parseBrainEvent, type WireBrainEvent } from "@dougbot/adapters/machine-protocol";
import {
  type ClaudeProcess,
  ClaudeStreamParser,
  runTurnOnProcess,
  STEER_CAPABILITY,
  STEER_NOW_CAPABILITY,
} from "../../runner/brain";

/** A person's message mid-turn cuts a thought or a call being written, never an answer (docs/adr/doug-0256). */
const stream = (event: unknown, parent: string | null = null) =>
  JSON.stringify({ type: "stream_event", parent_tool_use_id: parent, event });
const open = (content_block: unknown) => stream({ type: "content_block_start", content_block });
const close = stream({ type: "content_block_stop" });
const said = (text: string) => stream({ type: "content_block_delta", delta: { type: "text_delta", text } });
const stopped = (stop_reason: string) => stream({ type: "message_delta", delta: { stop_reason } });
const result = (text: string, terminal_reason?: string) =>
  JSON.stringify({ type: "result", subtype: "success", result: text, session_id: "s1", terminal_reason });
const read = (command_uuid: string) => JSON.stringify({ type: "command_lifecycle", state: "started", command_uuid });

test("the parser says when a call's input begins, and what a message finds it on", () => {
  const parser = new ClaudeStreamParser();
  parser.beginTurn();
  const push = (line: string) => parser.push(line).events;
  push(open({ type: "thinking" }));
  expect(parser.writing).toBeNull();
  push(close);
  push(open({ type: "text" }));
  expect(parser.writing).toBe("text");
  push(close);
  // Not known yet what that text was.
  expect(parser.writing).toBe("text");
  expect(push(open({ type: "tool_use", id: "t1", name: "Write" })).map(parseBrainEvent)).toEqual([
    { type: "call_writing", name: "Write" },
  ]);
  expect(parser.writing).toBeNull();
  // A subagent's blocks are its own.
  expect(
    push(stream({ type: "content_block_start", content_block: { type: "tool_use", name: "Bash" } }, "task")),
  ).toEqual([]);
  push(open({ type: "text" }));
  push(stopped("end_turn"));
  expect(parser.writing).toBe("closing");
});

function turn() {
  let line: (line: string) => void = () => {};
  const written: { uuid?: string; priority?: string }[] = [];
  const effort: string[] = [];
  const events: WireBrainEvent[] = [];
  const proc = {
    parser: new ClaudeStreamParser(),
    capabilities: [STEER_CAPABILITY, STEER_NOW_CAPABILITY],
    initSeen: true,
    exited: false,
    personRequests: 0,
    bridgeCalls: 0,
    lastLineAt: Date.now(),
    lastOutputAt: Date.now(),
    kill() {},
    onLine(heard: (line: string) => void) {
      line = heard;
      return () => {};
    },
    onExit: () => () => {},
    write(line: string) {
      const l = JSON.parse(line);
      written.push({ uuid: l.uuid, priority: l.priority });
      if (l.priority) effort.push("message");
    },
  } as unknown as ClaudeProcess;
  const done = runTurnOnProcess(proc, "faz o relatório", {
    emit: (e) => events.push(e),
    deltaMs: 0,
    hasten: (on) => effort.push(on ? "low" : "back"),
  });
  return { proc, done, written, effort, events, line: (l: string) => line(l) };
}
const ask = (uuid: string) => ({ uuid, text: "qual a capital da Austrália?" });

test("a cut thought is answered at low effort, the work goes back to its own, and nothing is glued to the reply", async () => {
  const t = turn();
  t.line(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t0", name: "Read" }] } }));
  t.line(
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t0", content: "" }] } }),
  );
  t.line(open({ type: "text" }));
  t.line(said("Vou montar o relatório."));
  t.line(close);
  t.line(open({ type: "tool_use", id: "t1", name: "Write" }));
  t.proc.turn?.steer([ask("u1")]);
  expect(t.written.at(-1)).toEqual({ uuid: "u1", priority: "now" });
  // Its effort goes down before the message is written.
  expect(t.effort).toEqual(["low", "message"]);
  t.line(result("Vou montar o relatório.", "aborted_streaming"));
  t.line(read("u1"));
  t.line(open({ type: "text" }));
  t.line(said("Camberra."));
  t.line(close);
  t.line(open({ type: "tool_use", id: "t2", name: "Write" }));
  expect(t.effort).toEqual(["low", "message", "back"]);
  t.line(close);
  t.line(result("O relatório está pronto."));
  const out = await t.done;
  expect(out.final).toMatchObject({ type: "done", text: "O relatório está pronto." });
  expect(t.effort).toEqual(["low", "message", "back"]);
});

test("a message during text waits to know what it was: an answer is finished first", async () => {
  const t = turn();
  t.line(open({ type: "text" }));
  t.line(said("O relatório está pronto."));
  t.proc.turn?.steer([ask("u1")]);
  expect(t.effort).toEqual([]);
  t.line(close);
  expect(t.effort).toEqual([]);
  t.line(stopped("end_turn"));
  expect(t.written.at(-1)).toEqual({ uuid: "u1", priority: "next" });
  t.line(result("O relatório está pronto."));
  t.line(read("u1"));
  t.line(result("Camberra."));
  expect((await t.done).final).toMatchObject({ text: "O relatório está pronto.\n\nCamberra." });
  expect(t.effort).toEqual(["message"]);
});

test("a message during text that led to a call cuts in there; one right after the request keeps the effort", async () => {
  const t = turn();
  t.proc.turn?.steer([ask("u0")]);
  expect(t.written.at(-1)).toEqual({ uuid: "u0", priority: "now" });
  expect(t.effort).toEqual(["message"]);
  t.line(read("u0"));
  t.line(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t0", name: "Read" }] } }));
  t.line(
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t0", content: "" }] } }),
  );
  t.line(open({ type: "text" }));
  t.line(said("Agora somo."));
  t.proc.turn?.steer([ask("u1")]);
  t.line(open({ type: "tool_use", id: "t1", name: "Bash" }));
  expect(t.written.at(-1)).toEqual({ uuid: "u1", priority: "now" });
  expect(t.effort).toEqual(["message", "low", "message"]);
  t.line(read("u1"));
  t.line(result("Pronto."));
  await t.done;
  expect(t.effort).toEqual(["message", "low", "message", "back"]);
});

test("what a cut turn spent is counted, once", () => {
  const parser = new ClaudeStreamParser();
  const spend = (outputTokens: number, usage: object, terminal_reason?: string) => {
    parser.beginTurn();
    const modelUsage = { "claude-opus-5-6": { inputTokens: 2, outputTokens, cacheReadInputTokens: 100 } };
    const line = JSON.stringify({ type: "result", subtype: "success", result: "", usage, modelUsage, terminal_reason });
    return parser.push(line).events.flatMap((e) => (e.type === "usage" ? [e.output] : []));
  };
  expect(spend(450, { input_tokens: 0, output_tokens: 0 }, "aborted_streaming")).toEqual([450]);
  expect(spend(1345, { input_tokens: 2, output_tokens: 895 })).toEqual([895]);
  expect(spend(1400, { input_tokens: 0, output_tokens: 0 }, "aborted_tools")).toEqual([55]);
});
