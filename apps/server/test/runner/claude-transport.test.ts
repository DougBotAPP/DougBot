import { describe, expect, test } from "bun:test";
import type { BrainSteerReply, WireBrainEvent } from "@dougbot/adapters/machine-protocol";
import { claudeBrainArgs } from "../../runner/brain";
import {
  adaptiveThinkingConfig,
  type CanUseToolHandler,
  type ClaudeAgentSdkAdapter,
  type ClaudeAgentSdkOptions,
  ClaudeCliStreamTransport,
  ClaudeSdkTransport,
  type ClaudeStreamProcessLike,
  claudeThinkingArgs,
  DEFAULT_SUBAGENT_GUIDANCE,
  SUBAGENT_START_HOOK,
  subagentStartHook,
} from "../../runner/claude-transport";
import { answerToolHook, controlHooks, mayBeOurHook } from "../../runner/tool-search";

describe("SubagentStart hook and control protocol integration", () => {
  test("controlHooks registers SubagentStart by default and can opt out", () => {
    const hooks = controlHooks();
    expect(hooks.SubagentStart).toEqual([{ hookCallbackIds: [SUBAGENT_START_HOOK], timeout: 10 }]);
    const without = controlHooks({ subagentStart: false });
    expect("SubagentStart" in without).toBe(false);
  });

  test("subagentStartHook builds default and custom additionalContext safely", () => {
    const def = subagentStartHook();
    expect(def).toEqual({
      hookSpecificOutput: {
        hookEventName: "SubagentStart",
        additionalContext: DEFAULT_SUBAGENT_GUIDANCE,
      },
    });
    expect(subagentStartHook("   ").hookSpecificOutput.additionalContext).toBe(DEFAULT_SUBAGENT_GUIDANCE);

    const custom = subagentStartHook("  Stay inside /workspace/repo.  ");
    expect(custom.hookSpecificOutput.additionalContext).toBe("Stay inside /workspace/repo.");

    const long = subagentStartHook("x".repeat(5_000));
    expect(long.hookSpecificOutput.additionalContext.length).toBe(4_000);
  });

  test("mayBeOurHook and answerToolHook answer SubagentStart control_request frames", () => {
    const ev = {
      type: "control_request",
      request_id: "sub-1",
      request: {
        subtype: "hook_callback",
        callback_id: SUBAGENT_START_HOOK,
        input: { hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "Explore" },
      },
    };
    expect(mayBeOurHook(JSON.stringify(ev))).toBe(true);
    const raw = answerToolHook(ev, [], { subagentContext: "Workspace policy: read-only research." });
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw ?? "")).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "sub-1",
        response: {
          hookSpecificOutput: {
            hookEventName: "SubagentStart",
            additionalContext: "Workspace policy: read-only research.",
          },
        },
      },
    });
  });
});

describe("adaptive thinking display configuration", () => {
  test("builds adaptive thinking config and CLI args", () => {
    expect(adaptiveThinkingConfig()).toEqual({ type: "adaptive", display: "summarized" });
    expect(adaptiveThinkingConfig("omitted")).toEqual({ type: "adaptive", display: "omitted" });
    expect(claudeThinkingArgs(adaptiveThinkingConfig())).toEqual(["--thinking-display", "summarized"]);
    expect(claudeThinkingArgs("omitted")).toEqual(["--thinking-display", "omitted"]);
    expect(claudeThinkingArgs(undefined)).toEqual([]);
  });

  test("claudeBrainArgs forwards --thinking-display only when configured", () => {
    const base = {
      session: "11111111-1111-4111-8111-111111111111",
      resume: false,
      strictMcp: true,
      promptTool: false,
      permissionMode: "dontAsk" as const,
    };
    expect(claudeBrainArgs(base)).not.toContain("--thinking-display");
    const withThinking = claudeBrainArgs({ ...base, thinkingDisplay: "summarized" });
    const idx = withThinking.indexOf("--thinking-display");
    expect(idx).toBeGreaterThan(-1);
    expect(withThinking[idx + 1]).toBe("summarized");
  });
});

describe("ClaudeCliStreamTransport", () => {
  test("separates open, sendTurn, steer, interrupt, setModel, setEffort, and close lifecycle", async () => {
    const writes: string[] = [];
    const controls: unknown[] = [];
    let closed = false;
    let steered: string[] = [];
    const fakeProc: ClaudeStreamProcessLike = {
      exited: false,
      subagentContext: undefined,
      turn: {
        steer(messages): BrainSteerReply {
          steered = messages.map((m) => m.uuid);
          return { status: "accepted", accepted: steered };
        },
      },
      write(data) {
        writes.push(data);
      },
      endInput() {},
      close() {
        closed = true;
        this.exited = true;
      },
      async startControl(_timeoutMs, appendSystemPrompt) {
        controls.push({ subtype: "initialize", appendSystemPrompt });
        return { ok: true, version: "2.1.350" };
      },
      async sendControl(req) {
        controls.push(req);
        return { ok: true };
      },
    };

    const transport = new ClaudeCliStreamTransport(fakeProc, async (_proc, opts) => {
      opts.emit({ type: "text_delta", text: `echo:${opts.prompt}` });
      return { final: { type: "done", text: `echo:${opts.prompt}` } };
    });

    expect(transport.kind).toBe("cli_stream_json");
    expect(transport.isOpen).toBe(false);

    const openRes = await transport.open({
      sessionId: "11111111-1111-4111-8111-111111111111",
      resume: false,
      cwd: "/tmp/work",
      appendSystemPrompt: "Agent system",
      subagentContext: "Custom subagent policy",
    });
    expect(openRes).toEqual({ ok: true, version: "2.1.350" });
    expect(transport.isOpen).toBe(true);
    expect(fakeProc.subagentContext).toBe("Custom subagent policy");

    const events: WireBrainEvent[] = [];
    const turn = await transport.sendTurn({ prompt: "hello", emit: (e) => events.push(e) });
    expect(turn.final).toEqual({ type: "done", text: "echo:hello" });
    expect(events).toEqual([{ type: "text_delta", text: "echo:hello" }]);

    expect(await transport.steer([{ uuid: "u1", text: "pivot" }])).toEqual({ status: "accepted", accepted: ["u1"] });
    expect(steered).toEqual(["u1"]);

    expect(await transport.interrupt()).toBe(true);
    expect(JSON.parse(writes[0] ?? "")).toMatchObject({
      type: "control_request",
      request: { subtype: "interrupt" },
    });

    expect(await transport.setModel("opus")).toEqual({ ok: true });
    expect(await transport.setEffort("high")).toEqual({ ok: true });
    expect(controls).toEqual([
      { subtype: "initialize", appendSystemPrompt: "Agent system" },
      { subtype: "set_model", model: "opus" },
      { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
    ]);

    await transport.close();
    expect(closed).toBe(true);
    expect(transport.isOpen).toBe(false);
    expect(await transport.setModel("sonnet")).toEqual({ ok: false, error: "transport closed" });
    expect(await transport.steer([{ uuid: "u2", text: "late" }])).toEqual({ status: "no_turn" });
  });
});

describe("ClaudeSdkTransport seam", () => {
  test("forwards adaptive thinking, SubagentStart hook, canUseTool, live controls, and stream frames", async () => {
    const capturedOptions: ClaudeAgentSdkOptions[] = [];
    const liveModels: string[] = [];
    const liveEfforts: Array<string | null> = [];
    const streamedSteers: Record<string, unknown>[] = [];
    let interrupted = false;
    let queryClosed = false;

    const canUseTool: CanUseToolHandler = async (toolName, input) => {
      if (toolName === "Bash" && String(input.command ?? "").includes("rm -rf")) {
        return { behavior: "deny", message: "destructive command blocked" };
      }
      return { behavior: "allow" };
    };

    const { promise: turnGate, resolve: releaseTurn } = Promise.withResolvers<void>();

    const fakeSdk: ClaudeAgentSdkAdapter = {
      query({ prompt, options }) {
        capturedOptions.push(options);
        return {
          async interrupt() {
            interrupted = true;
          },
          async setModel(model) {
            if (model) liveModels.push(model);
          },
          async setEffort(effort) {
            liveEfforts.push(effort);
          },
          async streamInput(messages) {
            for await (const msg of messages) streamedSteers.push(msg);
          },
          close() {
            queryClosed = true;
          },
          async *[Symbol.asyncIterator]() {
            yield {
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "checking plan" } },
            };
            yield {
              type: "stream_event",
              event: { type: "content_block_delta", delta: { type: "text_delta", text: `ok:${prompt}` } },
            };
            if (capturedOptions.length === 1) await turnGate;
            yield {
              type: "result",
              subtype: "success",
              session_id: options.sessionId,
              result: `ok:${prompt}`,
            };
          },
        };
      },
    };

    const transport = new ClaudeSdkTransport(fakeSdk);
    expect(transport.kind).toBe("agent_sdk");

    const opened = await transport.open({
      sessionId: "22222222-2222-4222-8222-222222222222",
      resume: false,
      cwd: "/workspace/project",
      model: "sonnet",
      effort: "medium",
      thinking: adaptiveThinkingConfig("summarized"),
      appendSystemPrompt: "System instructions",
      subagentContext: "Keep subagents scoped to /workspace/project.",
      canUseTool,
    });
    expect(opened).toEqual({ ok: true });
    expect(transport.isOpen).toBe(true);

    const events: WireBrainEvent[] = [];
    const turnPromise = transport.sendTurn({ prompt: "run tests", emit: (e) => events.push(e) });

    // Wait a microtask so query starts and activeQuery is bound.
    await Promise.resolve();
    const steerRes = await transport.steer([{ uuid: "s1", text: "focus on auth tests", urgent: true }]);
    expect(steerRes).toEqual({ status: "accepted", accepted: ["s1"] });
    expect(streamedSteers).toEqual([
      {
        type: "user",
        uuid: "s1",
        priority: "now",
        message: { role: "user", content: "focus on auth tests" },
      },
    ]);

    expect(await transport.setModel("opus")).toEqual({ ok: true });
    expect(await transport.setEffort("high")).toEqual({ ok: true });
    expect(liveModels).toEqual(["opus"]);
    expect(liveEfforts).toEqual(["high"]);

    releaseTurn();
    const firstResult = await turnPromise;
    expect(firstResult.final).toEqual({
      type: "done",
      text: "ok:run tests",
      session: { id: "22222222-2222-4222-8222-222222222222" },
    });
    expect(events).toEqual([
      { type: "reasoning_delta", text: "checking plan" },
      { type: "text_delta", text: "ok:run tests" },
    ]);

    // Inspect SDK options passed on turn 1.
    const opts1 = capturedOptions[0];
    expect(opts1?.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(opts1?.resume).toBeUndefined();
    expect(opts1?.canUseTool).toBe(canUseTool);
    const subagentCb = opts1?.hooks?.SubagentStart?.[0]?.callback;
    expect(subagentCb).toBeDefined();
    expect(await subagentCb?.({})).toEqual({
      hookSpecificOutput: {
        hookEventName: "SubagentStart",
        additionalContext: "Keep subagents scoped to /workspace/project.",
      },
    });
    expect(
      await opts1?.canUseTool?.("Bash", { command: "rm -rf /" }, { signal: new AbortController().signal }),
    ).toEqual({
      behavior: "deny",
      message: "destructive command blocked",
    });

    // Turn 2 resumes the session with updated model & effort.
    const secondResult = await transport.sendTurn({ prompt: "follow up", emit: () => {} });
    expect(secondResult.final).toMatchObject({ type: "done", text: "ok:follow up" });
    expect(capturedOptions[1]).toMatchObject({
      resume: "22222222-2222-4222-8222-222222222222",
      model: "opus",
      effort: "high",
      thinking: { type: "adaptive", display: "summarized" },
    });

    expect(interrupted).toBe(false);
    await transport.close();
    expect(transport.isOpen).toBe(false);
    expect(queryClosed).toBe(false);
  });
});
