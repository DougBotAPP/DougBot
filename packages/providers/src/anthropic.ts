import type Anthropic from "@anthropic-ai/sdk";
import type {
  BetaBase64ImageSource,
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  BetaTool,
  BetaToolResultContentBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { MODEL_CATALOG } from "./catalog";
import { initialUsage } from "./stream-usage";
import {
  type ContentBlock,
  deniedError,
  droppedReply,
  estimateTokens,
  hasToolImages,
  laidOut,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type ModelResult,
  type ModelUsage,
  PDF_MEDIA_TYPE,
  ProviderError,
  type StopReason,
  shortSaid,
  stableToolsFirst,
  type ToolImage,
  type ToolSpec,
  textOf,
  withoutImages,
} from "./types";

let anthropicSdk: Promise<typeof Anthropic> | null = null;
let anthropicCtor: typeof Anthropic | null = null;

/** Lazily loads `@anthropic-ai/sdk` on first Anthropic call so cold boot skips parsing the SDK. */
function loadAnthropic(): Promise<typeof Anthropic> {
  if (anthropicCtor) return Promise.resolve(anthropicCtor);
  anthropicSdk ??= import("@anthropic-ai/sdk").then(
    (m) => {
      anthropicCtor = m.default;
      return m.default;
    },
    (error) => {
      anthropicSdk = null;
      throw error;
    },
  );
  return anthropicSdk;
}

type AnthropicErrorKind =
  | "AnthropicError"
  | "APIError"
  | "BadRequestError"
  | "RateLimitError"
  | "AuthenticationError"
  | "PermissionDeniedError"
  | "InternalServerError"
  | "APIConnectionTimeoutError"
  | "APIConnectionError"
  | "APIUserAbortError";

function hasProtoName(error: unknown, name: string): boolean {
  let proto = error && typeof error === "object" ? Object.getPrototypeOf(error) : null;
  while (proto && proto !== Object.prototype) {
    if (proto.constructor?.name === name) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

function isAnthropicError<K extends AnthropicErrorKind>(
  error: unknown,
  kind: K,
): error is InstanceType<(typeof Anthropic)[K]> {
  if (anthropicCtor) return error instanceof anthropicCtor[kind];
  return error instanceof Error && hasProtoName(error, "AnthropicError") && hasProtoName(error, kind);
}

/** The tool a compatible endpoint gives structured output through: its input is the reply. */
const STRUCTURED_OUTPUT = "structured_output";

/** Lets a request say what happens to thinking the API can no longer read back (`block_binding`). */
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/**
 * Anthropic Messages API, streaming. A client is created per call with the
 * org's decrypted key (never cached or logged).
 *
 * - Prompt caching: the stable tools go first (`ToolSpec.stable`) with a
 *   breakpoint after the last one, so loading a tool group keeps them cached;
 *   every system block marked `cache` gets a breakpoint (the latest ones when
 *   the 4 allowed would be passed), and top-level automatic caching covers
 *   the growing conversation in tool loops. Each part of the tools is sorted
 *   by name so its prefix is deterministic. `cacheTtl: "1h"` makes the tool and
 *   system breakpoints last an hour; the automatic one stays at 5 minutes
 *   (longer entries must come first).
 * - Tool use: client tools with `eager_input_streaming`; inputs are validated
 *   by the Tool Gateway before anything runs. Thinking and other provider
 *   blocks come back as `opaque` and are replayed unchanged, only to the
 *   provider that wrote them.
 * - Preserved thinking: Claude reads a thinking block back only while the
 *   system prompt, the tools and every message before it are the ones it was
 *   written with, and refuses the call otherwise (accounts created since
 *   2026-08-31). A run's tools change between calls (a computer that stops
 *   answering, a permission turned on), so the API is asked to drop such a
 *   block instead. It drops every later thinking block with it, so the reply
 *   to that call is a `restart`: the thinking before it is never sent again.
 *   A call refused for its thinking all the same goes once more without any,
 *   and its reply is a `restart` too. Both show on `ModelResult.thinking`.
 * - Structured output: `outputSchema` maps to `output_config.format`.
 * - Models flagged `serverSideFallback` opt into Anthropic's server-side
 *   refusal fallback; the answering model is reported back for pricing.
 * - Mid-stream failures carry the usage seen so far (`ProviderError.partial`);
 *   a refused request keeps the API's error type and words.
 *
 * `compat` points it at another company's Anthropic-compatible endpoint
 * (`baseURL`, `id`). It keeps the beta client and the system blocks' cache
 * breakpoints, and leaves out what they don't all take: top-level caching
 * (each caches prompt prefixes by itself), fallbacks, eager input
 * streaming, `countTokens` and `output_config.format`. Structured output is a
 * `structured_output` tool, forced where `tool_choice: any` is honored, and
 * its input comes back as the reply's JSON text. Medium effort is sent as
 * `high`: Kimi and GLM take only low, high and max. Tool results' images are left out too, unless `compat.images`
 * says the model reads them (Claude served by Amazon Bedrock).
 */
export function createAnthropicProvider(
  options: {
    /** The provider's id in `PROVIDERS`. */
    id?: string;
    baseURL?: string;
    compat?: { toolChoiceAny: boolean; images?: boolean };
    maxRetries?: number;
    /** Tests only: scripted transport. */
    fetch?: typeof fetch;
  } = {},
): ModelProvider {
  const id = options.id ?? "anthropic";
  const { compat } = options;
  const client = async (apiKey: string, workspaceId?: string, baseURL?: string) => {
    const AnthropicCtor = await loadAnthropic();
    return new AnthropicCtor({
      apiKey,
      baseURL: baseURL ?? options.baseURL,
      maxRetries: options.maxRetries ?? 2,
      fetch: options.fetch,
      // Keys not scoped to a workspace must name one on every request.
      ...(workspaceId ? { defaultHeaders: { "anthropic-workspace-id": workspaceId } } : {}),
    });
  };

  return {
    id,
    async stream(input, { apiKey, workspaceId, endpoint, onDelta, onReasoning, onOutput }): Promise<ModelResult> {
      const request = laidOut(input);
      // A key that names its own address (a workspace endpoint, or DougBot's wallet relay serving a house key,
      // docs/adr/doug-0135-doug-wallet.md §8.5) is sent there instead of the provider's.
      const baseURL = endpoint?.style === "anthropic" ? endpoint.baseURL : undefined;
      const info = MODEL_CATALOG[request.model];
      const fallback = !compat && info?.serverSideFallback === true;
      const format = compat ? undefined : request.outputSchema;
      const answerSchema = compat ? request.outputSchema : undefined;
      const markTools = !compat && hasToolBreakpoint(request);
      const tools = [
        ...toTools(request.tools ?? [], !compat, markTools ? cacheControl(request) : undefined),
        ...(answerSchema
          ? [
              {
                name: STRUCTURED_OUTPUT,
                description:
                  "Answer by calling this tool once, with your whole answer as its input. Don't answer in text.",
                input_schema: answerSchema as BetaTool["input_schema"],
              },
            ]
          : []),
      ];
      const forced = Boolean(answerSchema && compat?.toolChoiceAny);
      // `none`: thinking off where the model allows it, `low` elsewhere. With thinking off a compatible
      // endpoint gets no effort: MiniMax takes one only on the model that always thinks. A forced tool is refused
      // while the model thinks, so that answer goes without thinking, or unforced on a model that always thinks.
      const thinkingOff = (request.effort === "none" || forced) && info?.leastThinking === "off";
      const asked = thinkingOff && compat ? undefined : request.effort === "none" ? "low" : request.effort;
      const effort = compat && asked === "medium" ? "high" : asked;
      const partial = initialUsage();
      const textOnly = Boolean(compat && !compat.images);
      const leftOut = textOnly && hasToolImages(request.messages);
      const params = (withThinking: boolean) => {
        // `block_binding` is taken only with thinking on; the call made without thinking goes plain.
        const bind = withThinking && !compat && !thinkingOff;
        const betas = [
          ...(fallback ? ["server-side-fallback-2026-07-01"] : []),
          ...(bind ? [THINKING_BINDING_BETA] : []),
        ];
        // Another company's endpoint (DeepSeek, Kimi, Z.ai, MiniMax) isn't trusted to take images, unless it says it does.
        const messages = toMessageParams(
          textOnly ? withoutImages(request.messages, request.model) : request.messages,
          id,
          withThinking,
          // Anthropic behind a compatible endpoint refuses a 1-hour breakpoint after the system's 5-minute ones.
          compat ? undefined : cacheControl(request),
        );
        // Claude behind a compatible endpoint (`commandcode:claude-*`, `custom:*claude*` / Bedrock) doesn't take
        // top-level automatic caching: place a moving 5-minute breakpoint on the trailing user message (e.g.
        // `tool_result` turns) so multi-step tool loops cache incrementally instead of re-billing O(N²).
        // Non-Claude compatible models cache prefixes automatically on the server and keep their exact wire shape.
        if (
          compat &&
          /claude/i.test(request.model) &&
          messages.length > 1 &&
          countMessageBreakpoints(messages) < MAX_BREAKPOINTS
        ) {
          markLastUserMessage(messages);
        }
        const systemBreakpoints = compat
          ? {
              control: { type: "ephemeral" as const },
              max: Math.max(0, MAX_BREAKPOINTS - countMessageBreakpoints(messages)),
            }
          : room(request, markTools);
        return {
          model: request.model,
          max_tokens: request.maxTokens,
          system: toSystem(request, systemBreakpoints),
          messages,
          ...(compat ? {} : { cache_control: { type: "ephemeral" as const } }),
          ...(tools.length > 0 ? { tools } : {}),
          ...(forced && thinkingOff ? { tool_choice: { type: "any" as const } } : {}),
          ...(thinkingOff
            ? { thinking: { type: "disabled" as const } }
            : bind
              ? {
                  thinking: {
                    type: "adaptive" as const,
                    block_binding: { prefix_mismatch_behavior: "drop_block" as const },
                  },
                }
              : {}),
          ...(format || effort
            ? {
                output_config: {
                  ...(format ? { format: { type: "json_schema" as const, schema: format } } : {}),
                  ...(effort ? { effort } : {}),
                },
              }
            : {}),
          ...(betas.length > 0 ? { betas } : {}),
          ...(fallback ? { fallbacks: "default" as const } : {}),
        };
      };
      // Pre-warm (`maxTokens` 0): the API writes the prompt to the cache and answers nothing, billing no output.
      if (request.maxTokens === 0 && !compat) {
        try {
          const message = await (await client(apiKey, workspaceId, baseURL)).beta.messages.create(
            { ...params(true), max_tokens: 0, stream: false },
            { signal: request.signal },
          );
          return {
            text: "",
            content: [],
            model: message.model,
            stopReason: "max_tokens",
            usage: usageOf(message),
          };
        } catch (error) {
          throw toProviderError(error);
        }
      }
      const call = async (withThinking: boolean): Promise<ModelResult> => {
        const stream = (await client(apiKey, workspaceId, baseURL)).beta.messages.stream(params(withThinking), {
          signal: request.signal,
        });
        stream.on("streamEvent", (event) => {
          if (event.type === "content_block_start" || event.type === "content_block_delta") onOutput?.();
          if (event.type === "message_start") {
            partial.inputTokens = event.message.usage.input_tokens;
            partial.cacheReadTokens = event.message.usage.cache_read_input_tokens ?? 0;
            partial.cacheWriteTokens = event.message.usage.cache_creation_input_tokens ?? 0;
            const long = event.message.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
            if (long > 0) partial.cacheWriteLongTokens = long;
          } else if (event.type === "message_delta") {
            partial.outputTokens = event.usage.output_tokens;
          } else if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
            partial.outputChars += event.delta.partial_json.length;
          } else if (event.type === "content_block_delta" && event.delta.type === "thinking_delta") {
            partial.outputChars += event.delta.thinking.length;
            onReasoning?.(event.delta.thinking);
          }
        });
        stream.on("text", (delta) => {
          partial.outputChars += delta.length;
          onDelta(delta);
        });
        // Anthropic took the call: what fails from here on broke the reply off.
        let reading = false;
        stream.on("connect", () => {
          reading = true;
        });
        const message = await stream.finalMessage().catch((error: unknown) => {
          throw reading && !request.signal?.aborted ? brokenOff(error) : error;
        });
        const dropped: Record<string, number> = {};
        for (const t of message.input_transformations ?? [])
          if (t.type === "thinking_dropped") dropped[t.reason] = (dropped[t.reason] ?? 0) + 1;
        const blocks = message.content.map((b) => fromContentBlock(b, id));
        const answer = answerSchema ? blocks.find(isAnswer) : undefined;
        // The answer as `output_config.format` gives it: the JSON as the only text, after any thinking.
        const content: ContentBlock[] = answer
          ? [...blocks.filter((b) => b.type === "opaque"), { type: "text", text: JSON.stringify(answer.input) }]
          : blocks;
        // Only a prefix mismatch takes the later blocks with it; one another model wrote (a fallback) goes alone.
        const [first] = content;
        if (first && (!withThinking || dropped.prefix_binding_mismatch)) first.restart = id;
        return {
          text: textOf(content),
          content,
          model: message.model,
          stopReason: answer ? "end_turn" : mapStopReason(message.stop_reason),
          usage: usageOf(message),
          ...(Object.keys(dropped).length > 0 ? { thinking: { dropped } } : {}),
          ...(leftOut ? { imagesLeftOut: true as const } : {}),
        };
      };
      const failure = (error: unknown) => {
        const mapped = toProviderError(error);
        if (partial.inputTokens !== null || partial.outputChars > 0) mapped.partial = partial;
        return mapped;
      };
      let refused: string;
      try {
        return await call(true);
      } catch (error) {
        if (!refusesThinking(error)) throw failure(error);
        refused = toProviderError(error).message;
      }
      try {
        return { ...(await call(false)), thinking: { refused } };
      } catch (error) {
        const last = failure(error);
        const told = new ProviderError(
          `${refused} (sent again without its thinking: ${last.message})`,
          last.retryable,
          last.status,
          last.partial,
          last.said,
        );
        told.dropped = last.dropped;
        throw told;
      }
    },

    ...(compat
      ? {}
      : {
          async countTokens(request: ModelRequest, { apiKey, workspaceId }: { apiKey: string; workspaceId?: string }) {
            try {
              const result = await (await client(apiKey, workspaceId)).beta.messages.countTokens({
                model: request.model,
                system: toSystem(request),
                messages: toMessageParams(request.messages, id),
                ...(request.tools && request.tools.length > 0 ? { tools: toTools(request.tools, true) } : {}),
              });
              return result.input_tokens;
            } catch (error) {
              throw toProviderError(error);
            }
          },
        }),
  };
}

const isAnswer = (b: ContentBlock): b is Extract<ContentBlock, { type: "tool_use" }> =>
  b.type === "tool_use" && b.name === STRUCTURED_OUTPUT;

/** Breakpoints a request may carry. */
const MAX_BREAKPOINTS = 4;

type CacheControl = { type: "ephemeral"; ttl?: "1h" };

const cacheControl = (request: ModelRequest): CacheControl =>
  request.cacheTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };

/** Static on-demand directory tools present on base turns: not a dynamically loaded tool group. */
const STATIC_DIRECTORY_TOOLS = new Set(["find_tools", "use_tool"]);

/** Minimum cacheable prefix length (tokens) enforced by Anthropic prompt caching per Claude family. */
function minCacheTokens(model: string): number {
  if (/(?:opus-4-[01]\b|opus-4$|sonnet-(?:3|4(?:-5)?|5-5))/i.test(model)) return 1024;
  if (/sonnet/i.test(model)) return 2048;
  if (/haiku-3/i.test(model)) return 2048;
  if (/haiku|opus|fable/i.test(model)) return 4096;
  return 1024;
}

function stableToolTokens(tools: readonly ToolSpec[]): number {
  let chars = 0;
  for (const t of tools) {
    if (!t.stable) continue;
    // Measure the serialized wire tool object (keys + eager_input_streaming + JSON schema), matching `promptChars`.
    chars += JSON.stringify({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      eager_input_streaming: true,
    }).length;
  }
  return estimateTokens(chars);
}

/**
 * Whether the stable tools prefix warrants a dedicated Anthropic cache breakpoint:
 * - Requires cumulative stable tool tokens to meet the model's minimum cache threshold so dead breakpoints are
 *   never emitted.
 * - Always placed when a dynamic (non-stable) tool group beyond `find_tools`/`use_tool` is loaded.
 * - On base turns (only static `find_tools`/`use_tool` after the stable core), placed only when a spare breakpoint
 *   slot remains after automatic + history + marked system blocks, warming the core-tool prefix for subsequent
 *   dynamic-group turns without ever evicting org-shared `system[1]` on multi-message turns.
 */
function hasToolBreakpoint(request: ModelRequest): boolean {
  const tools = request.tools;
  if (!tools?.length) return false;
  let hasStable = false;
  let hasNonStable = false;
  let hasDynamic = false;
  for (const t of tools) {
    if (t.stable) hasStable = true;
    else {
      hasNonStable = true;
      if (!STATIC_DIRECTORY_TOOLS.has(t.name)) hasDynamic = true;
    }
  }
  if (!hasStable || !hasNonStable) return false;
  if (stableToolTokens(tools) < minCacheTokens(request.model)) return false;
  if (hasDynamic) return true;
  const hasHistoryBreakpoint = request.messages.some(
    (m) => typeof m.content !== "string" && m.content.some((b) => b.type === "text" && b.cache),
  );
  const markedSystem =
    typeof request.system === "string" ? 1 : request.system.filter((b) => b.text.length > 0 && b.cache).length;
  return MAX_BREAKPOINTS - 1 - (hasHistoryBreakpoint ? 1 : 0) - markedSystem >= 1;
}

/** The system's breakpoints: what is left after the automatic one, the stable tools' one and the history's. */
const room = (request: ModelRequest, markTools = hasToolBreakpoint(request)) => ({
  control: cacheControl(request),
  max:
    MAX_BREAKPOINTS -
    1 -
    (markTools ? 1 : 0) -
    (request.messages.some((m) => typeof m.content !== "string" && m.content.some((b) => b.type === "text" && b.cache))
      ? 1
      : 0),
});

/**
 * The system as blocks, a breakpoint after each one marked `cache` (the latest `max` of them, so the request stays
 * within the 4 allowed). Without `breakpoints` (another company's endpoint) they stay plain 5-minute ones.
 */
function toSystem(request: ModelRequest, breakpoints?: { control: CacheControl; max: number }): BetaTextBlockParam[] {
  const control = breakpoints?.control ?? { type: "ephemeral" as const };
  if (typeof request.system === "string") {
    return [
      {
        type: "text",
        text: request.system,
        ...(breakpoints && breakpoints.max <= 0 ? {} : { cache_control: control }),
      },
    ];
  }
  const blocks = request.system.filter((b) => b.text.length > 0);
  const marked = blocks.filter((b) => b.cache);
  const kept = new Set(
    breakpoints ? (breakpoints.max > 0 ? marked.slice(Math.max(0, marked.length - breakpoints.max)) : []) : marked,
  );
  return blocks.map((b) => ({
    type: "text" as const,
    text: b.text,
    ...(kept.has(b) ? { cache_control: control } : {}),
  }));
}

/**
 * The stable tools first, then the others, each part by name; `control`: a breakpoint after the last stable tool
 * (another company's endpoint gets none).
 */
function toTools(tools: ToolSpec[], eager: boolean, control?: CacheControl): BetaTool[] {
  const ordered = stableToolsFirst(tools);
  const last = ordered.filter((t) => t.stable).length - 1;
  return ordered.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as BetaTool["input_schema"],
    ...(eager ? { eager_input_streaming: true } : {}),
    ...(control && i === last ? { cache_control: control } : {}),
  }));
}

const isThinking = (data: Record<string, unknown>) => data.type === "thinking" || data.type === "redacted_thinking";

/**
 * The messages as sent: the thinking before the last `restart` is left out, and all of it without
 * `withThinking`. A message left empty goes too (the API merges the turns around it).
 */
function toMessageParams(
  messages: ModelMessage[],
  provider: string,
  withThinking = true,
  control: CacheControl = { type: "ephemeral" },
): BetaMessageParam[] {
  let from = 0;
  messages.forEach((m, i) => {
    if (typeof m.content !== "string" && m.content.some((b) => b.restart === provider)) from = i;
  });
  return messages.flatMap<BetaMessageParam>(({ role, content }, i) => {
    if (typeof content === "string") return { role, content };
    const blocks = content.flatMap((b) => toBlockParam(b, provider, withThinking && i >= from, control));
    return blocks.length ? { role, content: blocks } : [];
  });
}

function attachment({ mediaType, data, name }: ToolImage): BetaToolResultContentBlockParam {
  if (mediaType === PDF_MEDIA_TYPE) {
    return {
      type: "document",
      source: { type: "base64", media_type: mediaType, data },
      ...(name ? { title: name } : {}),
    };
  }
  return {
    type: "image",
    source: { type: "base64", media_type: mediaType as BetaBase64ImageSource["media_type"], data },
  };
}

function toBlockParam(
  block: ContentBlock,
  provider: string,
  thinking: boolean,
  control: CacheControl,
): BetaContentBlockParam[] {
  switch (block.type) {
    case "text":
      // The history's end keeps the prompt's TTL: a message after a pause still reads the conversation (token-trim B8).
      return [{ type: "text", text: block.text, ...(block.cache ? { cache_control: control } : {}) }];
    case "tool_use":
      return [{ type: "tool_use", id: block.id, name: block.name, input: block.input }];
    case "tool_result":
      return [
        {
          type: "tool_result",
          tool_use_id: block.toolUseId,
          content: block.images?.length
            ? [{ type: "text", text: block.content }, ...block.images.map(attachment)]
            : block.content,
          ...(block.isError ? { is_error: true } : {}),
        },
      ];
    case "opaque":
      // Replayed exactly as received (thinking keeps its signature); another provider's would be refused.
      if (block.provider !== provider || (!thinking && isThinking(block.data))) return [];
      return [block.data as unknown as BetaContentBlockParam];
  }
}

function usageOf(message: BetaMessage): ModelUsage {
  return {
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
    cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
    ...((message.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0
      ? { cacheWriteLongTokens: message.usage.cache_creation?.ephemeral_1h_input_tokens }
      : {}),
  };
}

function fromContentBlock(block: BetaContentBlock, provider: string): ContentBlock {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "tool_use")
    return { type: "tool_use", id: block.id, name: block.name, input: (block.input ?? {}) as Record<string, unknown> };
  return { type: "opaque", provider, data: block as unknown as Record<string, unknown> };
}

function countMessageBreakpoints(messages: readonly BetaMessageParam[]): number {
  let count = 0;
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) {
      if ("cache_control" in b && b.cache_control != null) count++;
    }
  }
  return count;
}

/**
 * Attaches a 5-minute `cache_control` breakpoint to the last cacheable block of the last `user` message
 * unless that message already carries one (e.g. history end before per-turn notes). Returns whether a
 * breakpoint was attached.
 */
function markLastUserMessage(messages: BetaMessageParam[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") {
      if (!m.content) return false;
      messages[i] = {
        role: "user",
        content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }],
      };
      return true;
    }
    if (m.content.some((b) => "cache_control" in b && b.cache_control != null)) return false;
    for (let j = m.content.length - 1; j >= 0; j--) {
      const block = m.content[j];
      if (!block) continue;
      if (block.type === "text" && !block.text) continue;
      if (
        block.type === "text" ||
        block.type === "tool_result" ||
        block.type === "image" ||
        block.type === "document"
      ) {
        m.content[j] = { ...block, cache_control: { type: "ephemeral" } };
        return true;
      }
    }
    return false;
  }
  return false;
}

/** A 400 about the thinking sent back (a signature it can't verify, a block out of place): worth a call without it. */
const refusesThinking = (error: unknown) =>
  isAnthropicError(error, "BadRequestError") && /thinking|signature/i.test(error.message);

function mapStopReason(reason: string | null): StopReason {
  if (reason === "end_turn" || reason === "max_tokens" || reason === "refusal" || reason === "tool_use") return reason;
  return "other";
}

/** What the API said about a refused request. */
function saidIn(error: InstanceType<typeof Anthropic.APIError>) {
  const body = error.error as { error?: { message?: unknown } } | undefined;
  return (typeof body?.error?.message === "string" && shortSaid(body.error.message)) || undefined;
}

/**
 * A failure inside a reply under way: the connection, a stream that ends early or garbled, or Anthropic's own server
 * (`api_error`, `overloaded_error`) with no status, becomes a reply that broke off (`ProviderError.dropped`). A refusal
 * it names, and a tool input the model sampled wrong, stay as they are.
 */
function brokenOff(error: unknown): unknown {
  if (error instanceof ProviderError || isAnthropicError(error, "APIUserAbortError")) return error;
  if (isAnthropicError(error, "APIError")) {
    const serverSide = !error.type || error.type === "api_error" || error.type === "overloaded_error";
    if (error.status !== undefined || !serverSide) return error;
  } else if (error instanceof Error && error.message.startsWith("Unable to parse tool parameter JSON")) return error;
  const mapped = toProviderError(error);
  return droppedReply(mapped.message, mapped.said);
}

function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  // Most specific first: rate limits and server errors are worth retrying, bad requests and auth are not.
  if (isAnthropicError(error, "RateLimitError")) return new ProviderError("rate limited by provider", true, 429);
  if (isAnthropicError(error, "AuthenticationError")) return new ProviderError("invalid provider API key", false, 401);
  if (isAnthropicError(error, "PermissionDeniedError")) return deniedError(error.type, saidIn(error));
  if (isAnthropicError(error, "InternalServerError")) return new ProviderError("provider error", true, error.status);
  if (isAnthropicError(error, "APIConnectionTimeoutError")) return new ProviderError("provider timed out", true);
  if (isAnthropicError(error, "APIConnectionError")) return new ProviderError("could not reach provider", true);
  if (isAnthropicError(error, "APIUserAbortError")) return new ProviderError("request aborted", false);
  if (isAnthropicError(error, "APIError")) {
    const status = error.status;
    const said = saidIn(error);
    // Failed mid-stream with no words: the request was taken, so nothing says it was refused.
    if (status === undefined && !said && !error.type) return new ProviderError("provider error", true);
    const what = [status ?? "?", error.type].filter(Boolean).join(" ");
    return new ProviderError(
      `provider rejected the request (${what})${said ? `: ${said}` : ""}`,
      status === 529,
      status,
      undefined,
      said,
    );
  }
  // With eager input streaming a tool input can arrive as unparseable JSON: retrying the turn is the fix.
  if (isAnthropicError(error, "AnthropicError") || error instanceof SyntaxError) {
    return new ProviderError(`could not read the model's reply: ${error.message}`, true);
  }
  return new ProviderError(error instanceof Error ? error.message : String(error), false);
}
