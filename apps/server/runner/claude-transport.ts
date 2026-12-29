import type {
  BrainEffort,
  BrainSteerReply,
  BrainSteerRequest,
  WireBrainEvent,
} from "@dougbot/adapters/machine-protocol";
import {
  DEFAULT_SUBAGENT_GUIDANCE,
  SUBAGENT_START_HOOK,
  type SubagentStartHookResult,
  subagentStartHook,
} from "./tool-search";

export { DEFAULT_SUBAGENT_GUIDANCE, SUBAGENT_START_HOOK, type SubagentStartHookResult, subagentStartHook };

/**
 * Claude transport boundary and SDK adapter seam (docs/adr/doug-0254-capability-driven-providers-and-clean-turn-end.md).
 * Separates process/SDK transport lifecycle (`open`, `sendTurn`, `steer`, `interrupt`, `setModel`, `setEffort`, `close`)
 * from `brain.ts` stream parsing and session pool orchestration, with zero external runtime dependencies.
 */

export type ClaudeThinkingDisplay = "summarized" | "omitted";

export interface ClaudeThinkingConfig {
  type: "adaptive";
  display: ClaudeThinkingDisplay;
}

/** Builds an adaptive thinking config payload for Claude transports (`display` defaults to `"summarized"`). */
export function adaptiveThinkingConfig(display: ClaudeThinkingDisplay = "summarized"): ClaudeThinkingConfig {
  return { type: "adaptive", display };
}

/** CLI argv flags for adaptive thinking display when supported and configured (`--thinking-display <mode>`). */
export function claudeThinkingArgs(thinking?: ClaudeThinkingConfig | ClaudeThinkingDisplay): string[] {
  const display = typeof thinking === "string" ? thinking : thinking?.display;
  if (display === "summarized" || display === "omitted") return ["--thinking-display", display];
  return [];
}

/** A message handed to a Claude turn in progress (`brain.steer`). */
export type ClaudeSteerMessage = BrainSteerRequest["messages"][number];

/** Result of an outgoing control operation (`open`, `setModel`, `setEffort`). */
export interface ClaudeTransportControlResult {
  ok: boolean;
  error?: string;
  version?: string;
}

/** Decision returned by an SDK `canUseTool` permission callback (mirrors `@anthropic-ai/claude-agent-sdk`). */
export type CanUseToolDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message: string; interrupt?: boolean };

/** Permission callback seam matching `@anthropic-ai/claude-agent-sdk`'s `canUseTool` contract. */
export type CanUseToolHandler = (
  toolName: string,
  input: Record<string, unknown>,
  context: { signal: AbortSignal; toolUseId?: string },
) => Promise<CanUseToolDecision>;

export interface ClaudeTransportOpenOptions {
  sessionId: string;
  resume: boolean;
  cwd: string;
  model?: string;
  effort?: BrainEffort;
  thinking?: ClaudeThinkingConfig;
  appendSystemPrompt?: string;
  subagentContext?: string;
  canUseTool?: CanUseToolHandler;
  timeoutMs?: number;
}

export interface ClaudeTransportTurnOptions {
  prompt: string;
  emit: (event: WireBrainEvent) => void;
  signal?: AbortSignal;
  endInput?: boolean;
}

export interface ClaudeTransportTurnResult {
  final?: WireBrainEvent;
  died?: boolean;
  interrupted?: boolean;
}

/**
 * Transport lifecycle contract for Claude Code turns: implemented by both the existing stream-json CLI process
 * transport (`ClaudeCliStreamTransport`) and the Agent SDK adapter seam (`ClaudeSdkTransport`).
 */
export interface ClaudeTurnTransport {
  readonly kind: "cli_stream_json" | "agent_sdk";
  readonly isOpen: boolean;
  open(options: ClaudeTransportOpenOptions): Promise<ClaudeTransportControlResult>;
  sendTurn(options: ClaudeTransportTurnOptions): Promise<ClaudeTransportTurnResult>;
  steer(messages: ClaudeSteerMessage[]): Promise<BrainSteerReply>;
  interrupt(timeoutMs?: number): Promise<boolean>;
  setModel(model: string, timeoutMs?: number): Promise<ClaudeTransportControlResult>;
  setEffort(effort: BrainEffort | null, timeoutMs?: number): Promise<ClaudeTransportControlResult>;
  close(): Promise<void>;
}

// ── CLI stream-json transport adapter ────────────────────────────────────────

/** Structural view of `ClaudeProcess` in `brain.ts` so transport code stays decoupled with no import cycle. */
export interface ClaudeStreamProcessLike {
  exited: boolean;
  subagentContext?: string;
  turn: { steer(messages: ClaudeSteerMessage[]): BrainSteerReply } | null;
  write(data: string): void;
  endInput(): void;
  close(): void;
  startControl(timeoutMs?: number, appendSystemPrompt?: string): Promise<ClaudeTransportControlResult>;
  sendControl(
    request:
      | { subtype: "initialize"; appendSystemPrompt?: string }
      | { subtype: "set_model"; model: string }
      | { subtype: "apply_flag_settings"; settings: { effortLevel?: BrainEffort | null; fastMode?: boolean | null } },
    timeoutMs?: number,
  ): Promise<ClaudeTransportControlResult>;
}

/**
 * Wraps an existing `ClaudeProcess` + turn runner behind the `ClaudeTurnTransport` boundary.
 */
export class ClaudeCliStreamTransport implements ClaudeTurnTransport {
  readonly kind = "cli_stream_json" as const;
  private opened = false;
  private closed = false;

  constructor(
    private readonly proc: ClaudeStreamProcessLike,
    private readonly runTurn: (
      proc: ClaudeStreamProcessLike,
      options: ClaudeTransportTurnOptions,
    ) => Promise<ClaudeTransportTurnResult>,
  ) {}

  get isOpen(): boolean {
    return this.opened && !this.closed && !this.proc.exited;
  }

  async open(options: ClaudeTransportOpenOptions): Promise<ClaudeTransportControlResult> {
    if (this.closed || this.proc.exited) return { ok: false, error: "transport closed" };
    if (options.subagentContext !== undefined) this.proc.subagentContext = options.subagentContext;
    const res = await this.proc.startControl(options.timeoutMs, options.appendSystemPrompt);
    if (res.ok) this.opened = true;
    return res;
  }

  async sendTurn(options: ClaudeTransportTurnOptions): Promise<ClaudeTransportTurnResult> {
    if (this.closed || this.proc.exited) return { died: true };
    this.opened = true;
    return this.runTurn(this.proc, options);
  }

  async steer(messages: ClaudeSteerMessage[]): Promise<BrainSteerReply> {
    if (this.closed || this.proc.exited || !this.proc.turn) return { status: "no_turn" };
    return this.proc.turn.steer(messages);
  }

  async interrupt(): Promise<boolean> {
    if (this.closed || this.proc.exited) return false;
    const requestId = crypto.randomUUID();
    this.proc.write(
      `${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "interrupt" } })}\n`,
    );
    return true;
  }

  async setModel(model: string, timeoutMs?: number): Promise<ClaudeTransportControlResult> {
    if (this.closed || this.proc.exited) return { ok: false, error: "transport closed" };
    return this.proc.sendControl({ subtype: "set_model", model }, timeoutMs);
  }

  async setEffort(effort: BrainEffort | null, timeoutMs?: number): Promise<ClaudeTransportControlResult> {
    if (this.closed || this.proc.exited) return { ok: false, error: "transport closed" };
    return this.proc.sendControl({ subtype: "apply_flag_settings", settings: { effortLevel: effort } }, timeoutMs);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.opened = false;
    this.proc.close();
  }
}

// ── Agent SDK transport seam (zero external dependencies) ────────────────────

export interface ClaudeAgentSdkQueryHandle extends AsyncIterable<Record<string, unknown>> {
  interrupt?: () => Promise<void>;
  setModel?: (model?: string) => Promise<void>;
  setEffort?: (effort: BrainEffort | null) => Promise<void>;
  streamInput?: (messages: AsyncIterable<Record<string, unknown>>) => Promise<void>;
  close?: () => void;
}

export interface ClaudeAgentSdkOptions {
  cwd: string;
  sessionId: string;
  resume?: string;
  model?: string;
  effort?: BrainEffort;
  thinking?: ClaudeThinkingConfig;
  appendSystemPrompt?: string;
  hooks?: {
    SubagentStart?: Array<{
      matcher?: string;
      callback: (input: Record<string, unknown>) => Promise<SubagentStartHookResult>;
    }>;
  };
  canUseTool?: CanUseToolHandler;
  abortController?: AbortController;
}

/** Structural adapter interface ready for `@anthropic-ai/claude-agent-sdk` without bundling it today. */
export interface ClaudeAgentSdkAdapter {
  query(params: { prompt: string; options: ClaudeAgentSdkOptions }): ClaudeAgentSdkQueryHandle;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * `ClaudeTurnTransport` backed by a `ClaudeAgentSdkAdapter`, automatically wiring `SubagentStart` guidance,
 * `thinking: { type: "adaptive", display: "summarized" }` when configured, and `canUseTool` permission callbacks.
 */
export class ClaudeSdkTransport implements ClaudeTurnTransport {
  readonly kind = "agent_sdk" as const;
  private config: ClaudeTransportOpenOptions | null = null;
  private closed = false;
  private activeQuery: ClaudeAgentSdkQueryHandle | null = null;
  private activeAbort: AbortController | null = null;
  private turnCount = 0;

  constructor(private readonly sdk: ClaudeAgentSdkAdapter) {}

  get isOpen(): boolean {
    return this.config !== null && !this.closed;
  }

  async open(options: ClaudeTransportOpenOptions): Promise<ClaudeTransportControlResult> {
    if (this.closed) return { ok: false, error: "transport closed" };
    this.config = { ...options };
    return { ok: true };
  }

  async sendTurn(options: ClaudeTransportTurnOptions): Promise<ClaudeTransportTurnResult> {
    if (this.closed || !this.config) return { died: true };
    const cfg = this.config;
    const abortController = new AbortController();
    const onAbort = () => {
      abortController.abort(options.signal?.reason);
      void this.activeQuery?.interrupt?.().catch(() => {});
    };
    if (options.signal) {
      if (options.signal.aborted) {
        abortController.abort(options.signal.reason);
        return { interrupted: true };
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    const subagentGuidance = subagentStartHook(cfg.subagentContext);
    const shouldResume = cfg.resume || this.turnCount > 0;
    const sdkOptions: ClaudeAgentSdkOptions = {
      cwd: cfg.cwd,
      sessionId: cfg.sessionId,
      ...(shouldResume ? { resume: cfg.sessionId } : {}),
      ...(cfg.model ? { model: cfg.model } : {}),
      ...(cfg.effort ? { effort: cfg.effort } : {}),
      ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
      ...(cfg.appendSystemPrompt ? { appendSystemPrompt: cfg.appendSystemPrompt } : {}),
      hooks: {
        SubagentStart: [{ callback: async () => subagentGuidance }],
      },
      ...(cfg.canUseTool ? { canUseTool: cfg.canUseTool } : {}),
      abortController,
    };

    const query = this.sdk.query({ prompt: options.prompt, options: sdkOptions });
    this.activeQuery = query;
    this.activeAbort = abortController;
    this.turnCount += 1;

    let finalEvent: WireBrainEvent | undefined;
    let accumulated = "";
    try {
      for await (const frame of query) {
        const type = str(frame.type);
        if (type === "stream_event" && isObj(frame.event)) {
          const inner = frame.event;
          const delta = isObj(inner.delta) ? inner.delta : {};
          if (inner.type === "content_block_delta" && delta.type === "text_delta" && str(delta.text)) {
            const text = str(delta.text);
            accumulated += text;
            options.emit({ type: "text_delta", text });
          } else if (inner.type === "content_block_delta" && delta.type === "thinking_delta" && str(delta.thinking)) {
            options.emit({ type: "reasoning_delta", text: str(delta.thinking) });
          }
        } else if (type === "result") {
          const isErr = frame.is_error === true || (typeof frame.subtype === "string" && frame.subtype !== "success");
          const resultText = str(frame.result) || accumulated;
          if (isErr) {
            finalEvent = {
              type: "error",
              code: "claude_failed",
              message: resultText || "Claude SDK query failed.",
              retryable: false,
            };
          } else {
            finalEvent = {
              type: "done",
              text: resultText,
              session: { id: str(frame.session_id) || cfg.sessionId },
            };
          }
        }
      }
      if (abortController.signal.aborted && !finalEvent) return { interrupted: true };
      return finalEvent
        ? { final: finalEvent }
        : { final: { type: "done", text: accumulated, session: { id: cfg.sessionId } } };
    } catch (error) {
      if (abortController.signal.aborted) return { interrupted: true };
      return {
        final: {
          type: "error",
          code: "claude_failed",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        },
      };
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      if (this.activeQuery === query) this.activeQuery = null;
      if (this.activeAbort === abortController) this.activeAbort = null;
    }
  }

  async steer(messages: ClaudeSteerMessage[]): Promise<BrainSteerReply> {
    if (this.closed || !this.activeQuery) return { status: "no_turn" };
    if (!this.activeQuery.streamInput) {
      return { status: "unsupported", reason: "SDK query does not support live streamInput" };
    }
    const accepted: string[] = [];
    async function* frames() {
      for (const m of messages) {
        accepted.push(m.uuid);
        yield {
          type: "user",
          uuid: m.uuid,
          priority: m.urgent ? "now" : m.waitsForRunningTools ? "later" : "next",
          message: { role: "user", content: m.text },
        };
      }
    }
    await this.activeQuery.streamInput(frames());
    return { status: "accepted", accepted };
  }

  async interrupt(): Promise<boolean> {
    if (this.closed || !this.activeQuery) return false;
    this.activeAbort?.abort(new Error("interrupted"));
    if (this.activeQuery.interrupt) {
      await this.activeQuery.interrupt();
    }
    return true;
  }

  async setModel(model: string): Promise<ClaudeTransportControlResult> {
    if (this.closed || !this.config) return { ok: false, error: "transport closed" };
    const trimmed = model.trim();
    if (!trimmed) return { ok: false, error: "invalid model" };
    this.config = { ...this.config, model: trimmed };
    if (this.activeQuery?.setModel) {
      await this.activeQuery.setModel(trimmed);
    }
    return { ok: true };
  }

  async setEffort(effort: BrainEffort | null): Promise<ClaudeTransportControlResult> {
    if (this.closed || !this.config) return { ok: false, error: "transport closed" };
    this.config = { ...this.config, effort: effort ?? undefined };
    if (this.activeQuery?.setEffort) {
      await this.activeQuery.setEffort(effort);
    }
    return { ok: true };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.activeAbort?.abort(new Error("closed"));
    this.activeQuery?.close?.();
    this.activeQuery = null;
    this.activeAbort = null;
    this.config = null;
  }
}
