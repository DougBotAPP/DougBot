import { expect, test } from "bun:test";
import { BRAIN_LIMITS, parseBrainEvent, type WireBrainEvent } from "@dougbot/adapters/machine-protocol";
import { callLine, triedLines } from "../../../../packages/engine/src/continuation";
import { ClaudeStreamParser } from "../../runner/brain";
import { decodeGrokToolOutput } from "../../runner/brain-grok";

const message = (type: "assistant" | "user", content: unknown[], parent?: string | null) =>
  JSON.stringify({ type, parent_tool_use_id: parent, message: { content } });

const bash = { id: "b1", name: "Bash", input: { command: "pwd" } };
const search = { id: "w1", name: "WebSearch", input: { query: "tides" } };

function triedByController(events: WireBrainEvent[]) {
  const harness = events
    .map(parseBrainEvent)
    .flatMap((e) => (e?.type === "tool_call" && e.executed ? [callLine(e.name, e.input, e.executed)] : []));
  return triedLines([], harness, "", []);
}

// 8ebc1d6843: the controller saw no attempts when Claude Code did the work without our bridge.
test("Claude Code's own calls reach the tried list with their argument and outcome", () => {
  const blocks = ["one", "two"].map((text) => ({ type: "text", text }));
  for (const [call, label] of [
    [bash, "Bash(pwd)"],
    [search, "WebSearch(tides)"],
    [{ id: "f1", name: "WebFetch", input: { url: "https://example.org" } }, "WebFetch(https://example.org)"],
  ] as const) {
    for (const failed of [false, true]) {
      for (const content of ["", "one\ntwo", blocks]) {
        const parser = new ClaudeStreamParser();
        parser.beginTurn();
        parser.push(message("assistant", [{ type: "tool_use", ...call }]));
        const result = { type: "tool_result", tool_use_id: call.id, content, is_error: failed };
        const { events } = parser.push(message("user", [result]));
        expect(triedByController(events)).toEqual([
          `${label} → ${failed ? "failed: " : ""}${content === "" ? "(empty)" : "one two"}`,
        ]);
      }
    }
  }
});

// Every possible order in which any subset of the calls could finish before an interruption.
function* completions<T>(calls: T[]): Generator<T[]> {
  yield [];
  for (const call of calls) {
    for (const rest of completions(calls.filter((c) => c !== call))) yield [call, ...rest];
  }
}

// 781dd5d5bd: only the bridge reports its own starts. 2ebc7e905f: interrupted calls close separately.
test("parallel results consume only their own main-turn id once and leave exactly the unfinished calls", () => {
  const bridge = { id: "m1", name: "search_context", input: { query: "logs" } };
  const own = [
    bash,
    search,
    { id: "b2", name: "Bash", input: { command: "ls" } },
    { id: "x1", name: "mcp__agentes_other__read", input: { path: "notes" } },
  ];
  const calls = [...own, bridge];
  const uses = calls.map((c) => ({
    type: "tool_use",
    ...c,
    name: c === bridge ? "mcp__agentes__search_context" : c.name,
  }));
  const result = (id: string) => ({ type: "tool_result", tool_use_id: id, content: `output ${id}` });
  const late = message(
    "user",
    calls.map(({ id }) => result(id)),
  );
  for (const finished of completions(calls)) {
    for (const terminal_reason of ["aborted_tools", "aborted_streaming"]) {
      const parser = new ClaudeStreamParser();
      parser.beginTurn();
      const starts = parser.push(message("assistant", uses, null)).events;
      expect(starts).toEqual(own.map(({ id, name }) => ({ type: "tool_started", id, name })));
      // A subagent reusing an id cannot replace or consume a pending call.
      expect(parser.push(message("assistant", [{ ...uses[0], name: "Edit" }], "task")).events).toEqual([]);
      expect(parser.push(message("user", [result(bash.id)], "task")).events).toEqual([]);
      const results = finished.map(({ id }) => result(id));
      const batch = parser.push(message("user", [result("unknown"), ...results, ...results], null));
      expect(batch.events.map(parseBrainEvent)).toEqual(
        finished.map((c) => ({ type: "tool_call", ...c, executed: { content: `output ${c.id}` } })),
      );
      const end = parser.push(JSON.stringify({ type: "result", subtype: "success", terminal_reason }));
      expect(end.abortedTools).toBe(true);
      expect(end.interruptedTools ?? []).toEqual(calls.filter((c) => !finished.includes(c)));
      expect(parser.inFlight()).toEqual([]);
      parser.beginTurn();
      expect(parser.push(late).events).toEqual([]);
    }
  }
});

// 13d03923c6: Grok Build shares the parser. Decode native shell output before the wire's text limit.
// 687497144c: a split surrogate in the tail kept by callLine makes the tried list invalid for jsonb.
test("tool output keeps the longest complete Unicode prefix that fits, including decoded Grok bytes", () => {
  for (const [room, suffix] of ["", "", "🚀", "🚀!"].entries()) {
    const prefix = "a".repeat(BRAIN_LIMITS.toolText - room);
    const output = `${prefix}🚀!`;
    const envelope = JSON.stringify({ type: "Bash", output: [...Buffer.from(output)], output_file: null });
    for (const grok of [false, true]) {
      const parser = new ClaudeStreamParser();
      if (grok) parser.formatToolResult = decodeGrokToolOutput;
      parser.beginTurn();
      parser.push(message("assistant", [{ type: "tool_use", ...bash }]));
      const result = { type: "tool_result", tool_use_id: bash.id, content: grok ? envelope : output };
      const { events } = parser.push(message("user", [result]));
      const event = parseBrainEvent(events[0]);
      const text = event?.type === "tool_call" ? event.executed?.content : undefined;
      expect(text?.slice(prefix.length)).toBe(suffix);
      expect(text?.startsWith(prefix)).toBe(true);
      expect(triedByController(events)[0]?.endsWith(`a${suffix}`)).toBe(true);
    }
  }
});
