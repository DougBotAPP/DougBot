import type { BrainEffort } from "@dougbot/adapters";
import { type ModelMessage, modelInfo, modelProvider, type SystemBlock, type ToolSpec } from "@dougbot/providers";
import type { Agent } from "../agents";
import { turnNotes } from "../context";
import { EXPAND_TOOL } from "../context/tools";
import { cutOldToolSteps } from "../context-budget";
import type { GatewayResult, ModelGateway } from "../gateway";
import { type PrefixHashes, prefixHashes } from "../prompt-prefix";
import { apiToolSchema } from "../tools/directory";
import type { Brain, BrainEvent, BrainIO, BrainTurn } from "./types";

/**
 * The full conversation of the run as the model sees it (`Transcript.system`
 * and `.messages`): system blocks with cache breakpoints, and messages with
 * every block (tool calls, tool results, opaque provider blocks such as
 * thinking). `BrainTurn` carries a flattened text view of it for computer
 * brains; the model brain needs the exact blocks so resumes and prompt caches
 * stay valid, so it reads them here.
 */
export interface ModelConversation {
  system: SystemBlock[];
  messages: ModelMessage[];
  /** The trigger's message: the per-turn notes follow its text there (`turnNotes`); absent: in the system. */
  notesAt?: number;
}

export interface ModelBrainOptions {
  gateway: ModelGateway;
  /** The agent row (saves the gateway a lookup). */
  agent: Agent;
  maxOutputTokens: number;
  /** Read at the start of every turn (the engine appends to the same transcript between turns). */
  conversation(): ModelConversation;
  /** The agent's conversation, the same on each of its calls (`StreamOptions.session`). */
  session?: string;
  /** How long Claude's API keeps the prompt up to the conversation (`promptCacheTtl`); absent: 5 minutes. */
  cacheTtl?: "1h";
}

/**
 * Today's model step behind the `Brain` interface (ADR 0032): one call to the
 * Model Gateway per turn — budget reserved before the call, usage and cost
 * recorded by the gateway with `org_id`, `agent_id` and `run_id`, deltas
 * streamed — turned into neutral events.
 *
 * One `run()` is one model call. Tool calls are yielded without `executed`:
 * the engine runs them through the Tool Gateway, appends the results to the
 * transcript and calls `run()` again (the loop, its limits and pauses live in
 * the engine). `io.executeTool` is not used by this brain.
 *
 * Failures are thrown, not yielded as `error` events, so the engine classifies
 * them exactly as before the refactor (budget, credential, permanent provider
 * errors fail the run; transient ones retry the job).
 *
 * The gateway's full result (content blocks, stop reason, usage record and
 * cost) is kept in `last` for the engine: the transcript and the `model_call`
 * step need more than the neutral events carry.
 */
export class ModelBrain implements Brain {
  readonly kind = "model" as const;
  /** The gateway result of the last completed `run()`. */
  last: GatewayResult | null = null;
  /** The prompt-cache prefix the last `run()` sent, segment by segment (`prompt-prefix.ts`). */
  prefix: PrefixHashes | null = null;
  private cutCache: {
    hasExpand: boolean;
    messages: ModelMessage[];
    contents: ModelMessage["content"][];
    result: ModelMessage[];
  } | null = null;
  private notesCache: {
    notesAt: number | undefined;
    system: SystemBlock[];
    systemTexts: string[];
    prefixMessages: ModelMessage[];
    prefixContents: ModelMessage["content"][];
    laidSystem: SystemBlock[];
    laidNotes: { at: number; text: string } | undefined;
    unmarkedTrigger: ModelMessage | undefined;
  } | null = null;
  private toolsCache: {
    tools: BrainTurn["tools"];
    specs: ToolSpec[];
    hasExpand: boolean;
  } | null = null;
  private prefixCache: {
    model: string;
    tools: ToolSpec[] | undefined;
    system: SystemBlock[];
    first: ModelMessage | undefined;
    firstRole: ModelMessage["role"] | undefined;
    firstContent: ModelMessage["content"] | undefined;
    notes0: { at: number; text: string } | undefined;
    notes0Text: string | undefined;
    hashes: PrefixHashes;
  } | null = null;

  constructor(private readonly options: ModelBrainOptions) {}

  run(turn: BrainTurn, io: BrainIO): AsyncIterable<BrainEvent> {
    return this.turn(turn, io);
  }

  /** The gateway call a turn makes, as sent (a pre-warm sends the same with no output). */
  private request(turn: BrainTurn) {
    const { agent } = this.options;
    const conversation = this.options.conversation();
    const { system, notesAt } = conversation;
    const prevTools = this.toolsCache;
    const toolsSame =
      prevTools !== null &&
      prevTools.tools.length === turn.tools.length &&
      prevTools.tools.every((t, i) => t === turn.tools[i]);
    const specs: ToolSpec[] = toolsSame
      ? prevTools.specs
      : turn.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: apiToolSchema(t.inputSchema),
          ...(t.stable ? { stable: true } : {}),
        }));
    const hasExpand = toolsSame ? prevTools.hasExpand : turn.tools.some((t) => t.name === EXPAND_TOOL);
    if (!toolsSame) this.toolsCache = { tools: [...turn.tools], specs, hasExpand };

    const rawMessages = conversation.messages;
    const prevCut = this.cutCache;
    let messages: ModelMessage[];
    if (!hasExpand) {
      messages = rawMessages;
    } else if (
      prevCut?.hasExpand &&
      prevCut.messages.length === rawMessages.length &&
      prevCut.messages.every((m, i) => m === rawMessages[i] && prevCut.contents[i] === rawMessages[i]?.content)
    ) {
      messages = prevCut.result;
    } else {
      messages = cutOldToolSteps(rawMessages, turn.tools);
      this.cutCache = {
        hasExpand,
        messages: [...rawMessages],
        contents: rawMessages.map((m) => m.content),
        result: messages,
      };
    }

    // `turnNotes` only reads `system`, `notesAt`, and `messages[0..notesAt]`: reuse across tool steps when unchanged.
    const prefixLen = notesAt === undefined ? 0 : Math.min(messages.length, notesAt + 1);
    const prevNotes = this.notesCache;
    const notesSame =
      prevNotes !== null &&
      prevNotes.notesAt === notesAt &&
      prevNotes.system.length === system.length &&
      prevNotes.system.every((b, i) => b === system[i] && prevNotes.systemTexts[i] === system[i]?.text) &&
      prevNotes.prefixMessages.length === prefixLen &&
      prevNotes.prefixMessages.every(
        (m, i) => m === messages[i] && prevNotes.prefixContents[i] === messages[i]?.content,
      );
    let laidSystem: SystemBlock[];
    let laidNotes: { at: number; text: string } | undefined;
    let laidMessages: ModelMessage[];
    if (notesSame) {
      laidSystem = prevNotes.laidSystem;
      laidNotes = prevNotes.laidNotes;
      if (notesAt !== undefined && prevNotes.unmarkedTrigger !== undefined) {
        laidMessages = messages.slice();
        laidMessages[notesAt] = prevNotes.unmarkedTrigger;
      } else {
        laidMessages = messages;
      }
    } else {
      const laid = turnNotes(system, notesAt, messages);
      laidSystem = laid.system;
      laidNotes = laid.notes;
      laidMessages = laid.messages ?? messages;
      this.notesCache = {
        notesAt,
        system: [...system],
        systemTexts: system.map((b) => b.text),
        prefixMessages: messages.slice(0, prefixLen),
        prefixContents: messages.slice(0, prefixLen).map((m) => m.content),
        laidSystem,
        laidNotes,
        unmarkedTrigger: notesAt !== undefined && laid.messages ? laid.messages[notesAt] : undefined,
      };
    }
    const effort = turn.effort ?? defaultModelEffort(agent.model);
    return {
      orgId: turn.orgId,
      agentId: turn.agentId,
      agent,
      runId: turn.runId,
      personId: turn.personId ?? null,
      personWaiting: turn.personWaiting ?? false,
      system: laidSystem,
      messages: laidMessages,
      ...(laidNotes ? { notes: laidNotes } : {}),
      tools: specs.length > 0 ? specs : undefined,
      // The agent's effort, or "Automático"'s; the API takes low, medium and high. A fixed economic-tier model with
      // no effort set thinks low by default (doug-0226: output tokens are the expensive side; low still answers
      // simple tasks and leaves medium/high to an explicit choice or "Automático").
      ...(effort ? { effort: apiEffort(effort) } : {}),
      // An hour in a conversation, so a message after a pause reads it (`promptCacheTtl`).
      ...(this.options.cacheTtl ? { cacheTtl: this.options.cacheTtl } : {}),
      ...(this.options.session ? { session: this.options.session } : {}),
    };
  }

  /**
   * Writes the first turn's prompt to the provider's cache while the run waits for the person's next message
   * (token-trim B10): Claude's own API only, through the gateway (budget, usage and cost recorded), never failing.
   */
  async prewarm(turn: BrainTurn): Promise<void> {
    if (modelProvider(this.options.agent.model) !== "anthropic") return;
    await this.options.gateway.stream({ ...this.request(turn), maxTokens: 0, onDelta: () => {} }).catch(() => {});
  }

  private async *turn(turn: BrainTurn, io: BrainIO): AsyncGenerator<BrainEvent> {
    const { gateway, maxOutputTokens } = this.options;
    this.last = null;
    const request = this.request(turn);
    const model = this.options.agent.model;
    const first = request.messages[0];
    const notes0 = request.notes?.at === 0 ? request.notes : undefined;
    const prevPrefix = this.prefixCache;
    if (
      prevPrefix !== null &&
      prevPrefix.model === model &&
      prevPrefix.tools === request.tools &&
      prevPrefix.system === request.system &&
      prevPrefix.first === first &&
      prevPrefix.firstRole === first?.role &&
      prevPrefix.firstContent === first?.content &&
      prevPrefix.notes0 === notes0 &&
      prevPrefix.notes0Text === notes0?.text
    ) {
      this.prefix = prevPrefix.hashes;
    } else {
      const hashes = prefixHashes({ ...request, model });
      this.prefixCache = {
        model,
        tools: request.tools,
        system: request.system,
        first,
        firstRole: first?.role,
        firstContent: first?.content,
        notes0,
        notes0Text: notes0?.text,
        hashes,
      };
      this.prefix = hashes;
    }
    const deltas = eventQueue<BrainEvent>();
    const call = gateway
      .stream({
        ...request,
        maxTokens: maxOutputTokens,
        onDelta: (text) => deltas.push({ type: "text_delta", text }),
        onReasoning: (text) => deltas.push({ type: "reasoning_delta", text }),
        signal: io.signal,
        ...(io.firstOutputMs ? { firstOutputMs: io.firstOutputMs } : {}),
      })
      .then(
        (result) => {
          deltas.end();
          return result;
        },
        (error: unknown) => {
          deltas.fail(error);
          throw error;
        },
      );
    // The failure reaches the consumer through the queue (after the deltas streamed before it).
    call.catch(() => {});
    yield* deltas.drain();
    const result = await call;
    this.last = result;
    yield {
      type: "usage",
      input: result.usage.inputTokens,
      output: result.usage.outputTokens,
      source: "api",
      model: result.model,
    };
    for (const block of result.content) {
      if (block.type === "tool_use") yield { type: "tool_call", id: block.id, name: block.name, input: block.input };
    }
    yield { type: "done", text: result.text };
  }
}

/** A brain effort as the providers take it (`ModelRequest.effort`): `xhigh` and `max` are `high`. */
export const apiEffort = (effort: BrainEffort): "low" | "medium" | "high" =>
  effort === "low" || effort === "medium" ? effort : "high";

/**
 * The default effort of a fixed API model when the agent chose none: `low` for the economic tier (the catalog's
 * small or cheap models), so the provider doesn't think high by default; undefined for larger models, whose provider
 * default stands (doug-0226).
 */
export const defaultModelEffort = (model: string): BrainEffort | undefined => {
  const info = modelInfo(model);
  return info?.tier === "small" || info?.cheap ? "low" : undefined;
};

/**
 * Callback → async iterator bridge: pushed items are yielded in order; after
 * `fail` the buffered items are still yielded, then the error is thrown.
 */
function eventQueue<T>() {
  const items: T[] = [];
  let closed = false;
  let failure: { error: unknown } | null = null;
  let wake: (() => void) | null = null;
  const notify = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  return {
    push(item: T) {
      if (closed) return;
      items.push(item);
      notify();
    },
    end() {
      closed = true;
      notify();
    },
    fail(error: unknown) {
      failure = { error };
      closed = true;
      notify();
    },
    async *drain(): AsyncGenerator<T> {
      for (;;) {
        while (items.length > 0) yield items.shift() as T;
        if (closed) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      const failed = failure as { error: unknown } | null;
      if (failed) throw failed.error;
    },
  };
}
