import { afterEach, expect, test } from "bun:test";
import { EventEmitter, getEventListeners } from "node:events";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { AGY_CHAT_AGENT } from "../../runner/agy-home";
import { runAntigravityTurn } from "../../runner/brain-antigravity";
import { type CodexBrainEvent, CodexThreads, runCodexTurn } from "../../runner/brain-codex";
import { runCursorTurn } from "../../runner/brain-cursor";
import { runGrokTurn } from "../../runner/brain-grok";
import { BrainTextStream, brainExit, finishBrainProcess, readBrainProcess } from "../../runner/brain-process";
import { CODEX_MCP_SERVER } from "../../runner/mcp";
import type { Spawn } from "../../runner/scope-gate";
import { type ChildProcess, spawn } from "../../runner/spawn";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const reply = "ok";
const providers = {
  antigravity: {
    run: runAntigravityTurn,
    init: { event: "init", init: { agent: AGY_CHAT_AGENT, tools: ["view_file"] } },
    call: (ours: boolean) => ({
      event: "step_update",
      step_update: {
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: { parameters: { ServerName: ours ? CODEX_MCP_SERVER : "other" } },
      },
    }),
    delta: (text: string) => ({ event: "step_update", step_update: { step_type: "agent_response", text_delta: text } }),
    done: { event: "result", result: { status: "SUCCESS", response: reply } },
  },
  grok: {
    run: runGrokTurn,
    init: { type: "system", subtype: "init", tools: ["use_tool"], mcp_servers: [{ name: CODEX_MCP_SERVER }] },
    call: (ours: boolean) => {
      const input = { tool_name: `${ours ? CODEX_MCP_SERVER : "other"}__read` };
      return { type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "use_tool", input }] } };
    },
    delta: (text: string) => ({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    }),
    done: { type: "result", subtype: "success", result: reply },
  },
  cursor: {
    run: runCursorTurn,
    init: { type: "system", subtype: "init" },
    call: (ours: boolean) => ({
      type: "tool_call",
      subtype: "started",
      tool_call: { mcpToolCall: { args: { providerIdentifier: ours ? CODEX_MCP_SERVER : "other" } } },
    }),
    delta: (text: string) => ({ type: "assistant", timestamp_ms: 1, message: { content: [{ type: "text", text }] } }),
    done: { type: "result", subtype: "success", result: reply },
  },
  codex: {
    run: runCodexTurn,
    init: { type: "thread.started", thread_id: "thread" },
    call: (ours: boolean) => ({
      type: "item.started",
      item: { type: "tool_call", tool: ours ? "exec" : "exec_command" },
    }),
    delta: (text: string) => ({ type: "item.completed", item: { type: "agent_message", text } }),
    done: { type: "turn.completed" },
  },
};

type Provider = (typeof providers)[keyof typeof providers];
type Ending = "close" | "failed" | "error" | "abort" | "pre-aborted";
const secret = "sample-key";

async function turn(provider: Provider, lines: unknown[], ending: Ending = "close", stderr = "") {
  const cwd = tempDir("brain-process-");
  dirs.push(cwd);
  const home = path.join(cwd, "home");
  mkdirSync(home);
  const threads = new CodexThreads(path.join(cwd, "threads.json"));
  const controller = new AbortController();
  if (ending === "pre-aborted") controller.abort();
  const events: CodexBrainEvent[] = [];
  const spawn: Spawn = () => {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, stdin: new PassThrough(), stderr: new PassThrough() });
    // The last output can still be in the pipe at exit. Only close follows the drain.
    queueMicrotask(() => {
      const code = ending === "failed" ? 1 : 0;
      child.emit("exit", code);
      child.stderr.write(stderr.slice(0, 1000));
      child.stderr.end(stderr.slice(1000));
      stdout.once("end", () => {
        if (ending === "abort") controller.abort();
        if (ending === "error") child.emit("error", Object.assign(new Error("gone"), { code: "ENOENT" }));
        child.emit("close", code);
      });
      stdout.end(["bad json", "null", ...lines.map((l) => JSON.stringify(l))].join("\n"));
    });
    return child as unknown as ReturnType<Spawn>;
  };
  await provider.run(
    {
      cwd,
      folder: cwd,
      account: { id: "a", home },
      runId: "run",
      sessionId: "s",
      mcp: { token: "t" },
      chat: true,
      system: "",
      prompt: "hi",
    },
    {
      spawn,
      signal: controller.signal,
      platform: "linux",
      threads,
      chats: threads,
      workDir: path.join(cwd, "work"),
      codexVersion: () => "0.178.0",
      emit: (e) => events.push(e),
      redact: (t) => t.replaceAll(secret, "[secret]"),
      redactHold: secret.length - 1,
    },
  );
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  return events;
}

// 58dc5e59bd (Cursor), e9cd57e162 (Codex), a1831c0301 and 0276c7cdac (Antigravity).
// An allowed bridge or inert call must pass. A forbidden one stops even lines already buffered after it.
for (const [name, provider] of Object.entries(providers)) {
  test(`${name} chat ends once and prioritizes cancellation, then a breach, then a process error`, async () => {
    const { init, call, delta, done } = provider;
    for (const ending of ["close", "error", "abort", "pre-aborted"] as const) {
      for (const allowed of [true, false]) {
        const events = await turn(provider, [init, call(allowed), delta(reply), done], ending);
        const terminal = events.filter((e) => e.type === "done" || e.type === "error");
        expect(terminal).toHaveLength(1);
        const last = events.at(-1);
        if (ending === "abort" || ending === "pre-aborted")
          expect(last).toMatchObject({ type: "error", code: "canceled" });
        else if (!allowed) expect(last).toMatchObject({ type: "error", code: "tools_not_locked" });
        else if (ending === "error") expect(last).toMatchObject({ type: "error", code: `${name}_missing` });
        else expect(last).toEqual({ type: "done", text: reply, session: { id: "s" } });
        if (!allowed) expect(events).toEqual(terminal);
      }
    }
  });
}

// cad60cb26c: report a refused Codex flag. 3113b94c6f: a network failure during auth keeps the account signed in.
test("the first complete diagnostic in each CLI's stderr tail still determines its error", async () => {
  const refusal = "error: unexpected argument '--flag'";
  const network = 'AGY_ERROR: {"message":"Authentication required: connection refused"}';
  for (const extra of [-1, 0, 1]) {
    const codex = await turn(providers.codex, [], "failed", `${refusal}\n`.padEnd(2000 + extra, "x"));
    const agy = await turn(providers.antigravity, [], "failed", `${network}\n`.padEnd(4000 + extra, "x"));
    const last = codex.at(-1);
    expect(last?.type === "error" && last.message.includes("0.178.0")).toBe(extra <= 0);
    const error = agy.at(-1);
    expect(error).toMatchObject({ type: "error", code: "antigravity_failed", retryable: true });
    expect(error?.type === "error" && error.cause === "network").toBe(extra <= 0);
  }
});

// d8a8c7a0d1: token-sized deltas once let secrets out in pieces. Check every cut and the final held tail.
test("redaction across deltas gives the same text as redaction in one piece", async () => {
  for (const provider of [providers.cursor, providers.grok, providers.antigravity]) {
    for (let cut = 0; cut <= secret.length; cut++) {
      const { init, delta, done } = provider;
      const events = await turn(provider, [
        init,
        delta(`before ${secret.slice(0, cut)}`),
        delta(`${secret.slice(cut)} after`),
        done,
      ]);
      expect(events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("")).toBe("before [secret] after");
      expect(events.at(-1)?.type).toBe("done");
    }
  }
});

// c9428be905: a completed turn cannot give up its bridge while its process is still draining stdio.
test("closing stdin waits for the real child's trailing bytes and exit status", async () => {
  for (const status of [0, 1, 7]) {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
      for await (const _ of process.stdin) {}
      await Bun.sleep(10);
      await Bun.write(Bun.stderr, "done 🧭");
      process.exitCode = ${status};
    `,
      ],
      { stdio: "pipe" },
    );
    const exited = brainExit(child);
    await finishBrainProcess(child, exited);
    expect(child.exitCode).toBe(status);
    expect(await exited).toEqual({ code: status, stderr: "done 🧭" });
  }
});

test("diagnostics are independent of UTF-8 chunk boundaries and keep whole characters at both tail limits", async () => {
  for (const limit of [2000, 4000]) {
    const text = `α🧭${"x".repeat(limit - 3)}é🙂`;
    const bytes = Buffer.from(text);
    for (const i of [
      1,
      2,
      3,
      4,
      5,
      6,
      bytes.length - 5,
      bytes.length - 4,
      bytes.length - 3,
      bytes.length - 2,
      bytes.length - 1,
    ]) {
      const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
      const result = brainExit(child as unknown as ChildProcess, limit);
      child.stderr.write(bytes.subarray(0, i));
      child.stderr.end(bytes.subarray(i));
      child.emit("close", 0);
      expect((await result).stderr).toBe(text.slice(-limit));
    }
    const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
    const result = brainExit(child as unknown as ChildProcess, limit);
    const rest = "y".repeat(limit - 1);
    child.stderr.end(Buffer.from(`🧭${rest}`));
    child.emit("close", 0);
    expect((await result).stderr).toBe(rest);
  }
});

test("a streamed delta never splits a supplementary character at the redaction boundary", () => {
  const text = "a🧭b👩‍💻🙂";
  for (let hold = 0; hold <= text.length; hold++) {
    for (let i = 0; i <= text.length; i++) {
      const chunks: string[] = [];
      const stream = new BrainTextStream(
        (s) => s,
        hold,
        (e) => chunks.push(e.text),
      );
      stream.flush(text.slice(0, i));
      stream.flush(text.slice(i));
      stream.flush();
      expect(chunks.join("")).toBe(text);
      expect(chunks.map((s) => Buffer.from(s).toString()).join("")).toBe(text);
    }
  }
});

test("readBrainProcess splits CRLF and multi-byte UTF-8 across chunk boundaries and halts mid-chunk on breach", async () => {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stdin: new PassThrough(), stderr: new PassThrough() });
  const seen: string[] = [];
  const emoji = Buffer.from("ok 🧭\r\n");
  const done = readBrainProcess(child as unknown as ChildProcess, {
    signal: new AbortController().signal,
    onLine(line) {
      seen.push(line);
      if (line === "STOP") return "blocked";
      return undefined;
    },
  });
  // Split \r and \n across two chunks, plus split a 4-byte emoji mid-codepoint.
  stdout.write(Buffer.from("first\r"));
  stdout.write(Buffer.from("\nsecond\n"));
  stdout.write(emoji.subarray(0, 5));
  stdout.write(emoji.subarray(5));
  stdout.write(Buffer.from("trailing-no-nl"));
  stdout.end();
  child.emit("close", 0);
  const exit = await done;
  expect(exit.breach).toBeUndefined();
  expect(seen).toEqual(["first", "second", "ok 🧭", "trailing-no-nl"]);

  // Mid-chunk breach: lines buffered in the same chunk after STOP must never be delivered.
  const stdout2 = new PassThrough();
  const child2 = Object.assign(new EventEmitter(), {
    stdout: stdout2,
    stdin: new PassThrough(),
    stderr: new PassThrough(),
  });
  const seen2: string[] = [];
  const done2 = readBrainProcess(child2 as unknown as ChildProcess, {
    signal: new AbortController().signal,
    onLine(line) {
      seen2.push(line);
      return line === "STOP" ? "breach-reason" : undefined;
    },
  });
  stdout2.write(Buffer.from("before\nSTOP\nafter-1\nafter-2\n"));
  stdout2.end();
  child2.emit("close", 0);
  const exit2 = await done2;
  expect(exit2.breach).toBe("breach-reason");
  expect(seen2).toEqual(["before", "STOP"]);
});
