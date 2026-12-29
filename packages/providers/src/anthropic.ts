import type {
  BetaBase64ImageSource,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  BetaTool,
  BetaToolResultContentBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { MODEL_CATALOG } from "./catalog";
import { sseData } from "./sse";
import { initialUsage } from "./stream-usage";
import {
  type ContentBlock,
  deniedError,
  droppedReply,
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

const ANTHROPIC_API = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
/** Never stall failover behind a long `Retry-After` sleep (429/529/503): let the engine fail over immediately. */
const MAX_RETRY_SLEEP_MS = 1_500;

/** The tool a compatible endpoint gives structured output through: its input is the reply. */
const STRUCTURED_OUTPUT = "structured_output";

/** Lets a request say what happens to thinking the API can no longer read back (`block_binding`). */
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);

interface StreamBlockState {
  block: Raw;
  text: string;
  partialJson: string;
}

class AnthropicApiError extends Error {
  constructor(
    public readonly status: number | undefined,
    public readonly type: string | undefined,
    public readonly rawMessage: string | undefined,
  ) {
    super(rawMessage ?? type ?? "provider error");
    this.name = "AnthropicApiError";
  }
}

class ToolJsonParseError extends SyntaxError {
  constructor(message: string) {
    super(`Unable to parse tool parameter JSON from model: ${message}`);
    this.name = "ToolJsonParseError";
  }
}

class AbortRequestError extends Error {
  constructor() {
    super("request aborted");
    this.name = "AbortRequestError";
  }
}

function parseRetryAfterMs(headers: Headers): number | null {
  const ms = headers.get("retry-after-ms");
  if (ms !== null) {
    const parsed = Number.parseFloat(ms);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number.parseFloat(raw) * 1000;
  const dateMs = Date.parse(raw);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new AbortRequestError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortRequestError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || /timed?\s*out/i.test(error.message));
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return (
    Boolean(signal?.aborted) ||
    error instanceof AbortRequestError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

async function fetchAnthropic(
  http: typeof fetch,
  url: string,
  init: RequestInit,
  maxRetries: number,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await http(url, init);
    } catch (error) {
      if (isAbortError(error, init.signal ?? undefined)) throw new AbortRequestError();
      if (attempt < maxRetries) {
        await sleepAbortable(Math.min(250 * 2 ** attempt, 1_000), init.signal ?? undefined);
        continue;
      }
      throw new ProviderError(isTimeoutError(error) ? "provider timed out" : "could not reach provider", true);
    }
    if (res.ok) return res;
    const retryableStatus = res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
    if (attempt < maxRetries && retryableStatus) {
      const retryAfterMs = parseRetryAfterMs(res.headers);
      // Bail out immediately on long Retry-After headers so the engine's failover runs instead of sleeping up to 120s.
      if (retryAfterMs === null || retryAfterMs <= MAX_RETRY_SLEEP_MS) {
        await res.body?.cancel().catch(() => {});
        const delay = retryAfterMs !== null ? retryAfterMs : Math.min(250 * 2 ** attempt, 1_000);
        await sleepAbortable(delay, init.signal ?? undefined);
        continue;
      }
    }
    return res;
  }
}

async function httpFailure(res: Response): Promise<AnthropicApiError> {
  const text = await res.text().catch(() => "");
  let parsed: Raw | null = null;
  if (text) {
    try {
      parsed = obj(JSON.parse(text));
    } catch {
      parsed = null;
    }
  }
  const errObj = obj(parsed?.error) ?? parsed;
  const type = typeof errObj?.type === "string" ? errObj.type : undefined;
  const message = typeof errObj?.message === "string" ? errObj.message : undefined;
  return new AnthropicApiError(res.status, type, message);
}

/**
 * Anthropic Messages API, streaming directly over `fetch` + `sseData` (no per-call SDK client/wrapper overhead).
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
 * (`baseURL`, `id`). It keeps the system blocks' cache breakpoints, and leaves
 * out what they don't all take: top-level caching (each caches prompt prefixes
 * by itself), fallbacks, eager input streaming, `countTokens` and
 * `output_config.format`. Structured output is a `structured_output` tool,
 * forced where `tool_choice: any` is honored, and its input comes back as the
 * reply's JSON text. Medium effort is sent as `high`: Kimi and GLM take only
 * low, high and max. Tool results' images are left out too, unless
 * `compat.images` says the model reads them (Claude served by Amazon Bedrock).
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
  const maxRetries = Math.max(0, options.maxRetries ?? 0);
  const endpointOf = (baseURL?: string) => (baseURL ?? options.baseURL ?? ANTHROPIC_API).replace(/\/+$/, "");
  const headersOf = (apiKey: string, workspaceId: string | undefined, betas: string[], accept: string) => ({
    "content-type": "application/json",
    accept,
    "x-api-key": apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
    ...(betas.length > 0 ? { "anthropic-beta": betas.join(",") } : {}),
    // Keys not scoped to a workspace must name one on every request.
    ...(workspaceId ? { "anthropic-workspace-id": workspaceId } : {}),
  });

  return {
    id,
    async stream(input, { apiKey, workspaceId, endpoint, onDelta, onReasoning, onOutput }): Promise<ModelResult> {
      const http = options.fetch ?? globalThis.fetch;
      const request = laidOut(input);
      // A key that names its own address (a workspace endpoint, or DougBot's wallet relay serving a house key,
      // docs/adr/doug-0135-doug-wallet.md §8.5) is sent there instead of the provider's.
      const baseURL = endpoint?.style === "anthropic" ? endpoint.baseURL : undefined;
      const messagesUrl = `${endpointOf(baseURL)}/v1/messages`;
      const info = MODEL_CATALOG[request.model];
      const fallback = !compat && info?.serverSideFallback === true;
      const format = compat ? undefined : request.outputSchema;
      const answerSchema = compat ? request.outputSchema : undefined;
      const tools = [
        ...toTools(request.tools ?? [], !compat, compat ? undefined : cacheControl(request)),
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
      const buildParams = (withThinking: boolean) => {
        // `block_binding` is taken only with thinking on; the call made without thinking goes plain.
        const bind = withThinking && !compat && !thinkingOff;
        const betas = [
          ...(fallback ? ["server-side-fallback-2026-07-01"] : []),
          ...(bind ? [THINKING_BINDING_BETA] : []),
        ];
        const body = {
          model: request.model,
          max_tokens: request.maxTokens,
          system: toSystem(request, compat ? undefined : room(request)),
          // Another company's endpoint (DeepSeek, Kimi, Z.ai, MiniMax) isn't trusted to take images, unless it says it does.
          messages: toMessageParams(
            textOnly ? withoutImages(request.messages, request.model) : request.messages,
            id,
            withThinking,
            // Anthropic behind a compatible endpoint refuses a 1-hour breakpoint after the system's 5-minute ones.
            compat ? undefined : cacheControl(request),
          ),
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
          ...(fallback ? { fallbacks: "default" as const } : {}),
        };
        return { body, betas };
      };
      // Pre-warm (`maxTokens` 0): the API writes the prompt to the cache and answers nothing, billing no output.
      if (request.maxTokens === 0 && !compat) {
        try {
          const { body, betas } = buildParams(true);
          const res = await fetchAnthropic(
            http,
            messagesUrl,
            {
              method: "POST",
              headers: headersOf(apiKey, workspaceId, betas, "application/json"),
              body: JSON.stringify({ ...body, max_tokens: 0, stream: false }),
              signal: request.signal,
            },
            maxRetries,
          );
          if (!res.ok) throw await httpFailure(res);
          const message = (await res.json()) as BetaMessage;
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
        const { body, betas } = buildParams(withThinking);
        const res = await fetchAnthropic(
          http,
          messagesUrl,
          {
            method: "POST",
            headers: headersOf(apiKey, workspaceId, betas, "text/event-stream"),
            body: JSON.stringify({ ...body, stream: true }),
            signal: request.signal,
          },
          maxRetries,
        );
        if (!res.ok) throw await httpFailure(res);
        if (!res.body) throw droppedReply("could not read the model's reply: empty response body");
        // Anthropic took the call: what fails from here on broke the reply off.
        let reading = true;
        let model = request.model;
        let stopReason: string | null = null;
        let stopped = false;
        let inputTokens = 0;
        let outputTokens = 0;
        let cacheReadTokens = 0;
        let cacheWriteTokens = 0;
        let cacheWriteLongTokens = 0;
        let transformations: { type?: string; reason?: string }[] = [];
        const states: (StreamBlockState | undefined)[] = [];
        try {
          for await (const rawData of sseData(res.body)) {
            const event = JSON.parse(rawData) as Raw;
            const eventType = event.type;
            if (eventType === "content_block_delta") {
              onOutput?.();
              const delta = obj(event.delta);
              const idx = typeof event.index === "number" ? event.index : -1;
              const entry = idx >= 0 ? states[idx] : undefined;
              if (!delta || !entry) continue;
              const dType = delta.type;
              if (dType === "text_delta" && typeof delta.text === "string") {
                entry.text += delta.text;
                partial.outputChars += delta.text.length;
                onDelta(delta.text);
              } else if (dType === "input_json_delta" && typeof delta.partial_json === "string") {
                entry.partialJson += delta.partial_json;
                partial.outputChars += delta.partial_json.length;
              } else if (dType === "thinking_delta" && typeof delta.thinking === "string") {
                const prev = typeof entry.block.thinking === "string" ? entry.block.thinking : "";
                entry.block.thinking = `${prev}${delta.thinking}`;
                partial.outputChars += delta.thinking.length;
                onReasoning?.(delta.thinking);
              } else if (dType === "signature_delta" && typeof delta.signature === "string") {
                const prev = typeof entry.block.signature === "string" ? entry.block.signature : "";
                entry.block.signature = `${prev}${delta.signature}`;
              } else if (dType === "citations_delta" && delta.citation !== undefined) {
                const list = Array.isArray(entry.block.citations) ? entry.block.citations : [];
                list.push(delta.citation);
                entry.block.citations = list;
              }
            } else if (eventType === "content_block_start") {
              onOutput?.();
              const idx = typeof event.index === "number" ? event.index : states.length;
              const cb = obj(event.content_block);
              if (cb) {
                states[idx] = {
                  block: { ...cb },
                  text: typeof cb.text === "string" ? cb.text : "",
                  partialJson: "",
                };
              }
            } else if (eventType === "content_block_stop") {
              const idx = typeof event.index === "number" ? event.index : -1;
              const entry = idx >= 0 ? states[idx] : undefined;
              if (entry && entry.block.type === "tool_use" && entry.partialJson) {
                try {
                  entry.block.input = JSON.parse(entry.partialJson);
                } catch (err) {
                  throw new ToolJsonParseError(err instanceof Error ? err.message : String(err));
                }
                entry.partialJson = "";
              }
            } else if (eventType === "message_start") {
              const msg = obj(event.message);
              if (msg) {
                if (typeof msg.model === "string" && msg.model) model = msg.model;
                if (Array.isArray(msg.input_transformations)) {
                  transformations = msg.input_transformations as { type?: string; reason?: string }[];
                }
                const u = obj(msg.usage);
                if (u) {
                  if (typeof u.input_tokens === "number") {
                    inputTokens = u.input_tokens;
                    partial.inputTokens = u.input_tokens;
                  }
                  if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
                  const read = typeof u.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : 0;
                  const write = typeof u.cache_creation_input_tokens === "number" ? u.cache_creation_input_tokens : 0;
                  cacheReadTokens = read;
                  cacheWriteTokens = write;
                  partial.cacheReadTokens = read;
                  partial.cacheWriteTokens = write;
                  const cc = obj(u.cache_creation);
                  const long = typeof cc?.ephemeral_1h_input_tokens === "number" ? cc.ephemeral_1h_input_tokens : 0;
                  if (long > 0) {
                    cacheWriteLongTokens = long;
                    partial.cacheWriteLongTokens = long;
                  }
                }
              }
            } else if (eventType === "message_delta") {
              const delta = obj(event.delta);
              if (delta && "stop_reason" in delta) {
                stopReason = typeof delta.stop_reason === "string" ? delta.stop_reason : null;
              }
              const u = obj(event.usage);
              if (u) {
                if (typeof u.output_tokens === "number") {
                  outputTokens = u.output_tokens;
                  partial.outputTokens = u.output_tokens;
                }
                // Compatible endpoints (MiniMax) send the prompt token count on `message_delta`.
                if (typeof u.input_tokens === "number") {
                  inputTokens = u.input_tokens;
                  partial.inputTokens = u.input_tokens;
                }
                if (typeof u.cache_read_input_tokens === "number") {
                  cacheReadTokens = u.cache_read_input_tokens;
                  partial.cacheReadTokens = u.cache_read_input_tokens;
                }
                if (typeof u.cache_creation_input_tokens === "number") {
                  cacheWriteTokens = u.cache_creation_input_tokens;
                  partial.cacheWriteTokens = u.cache_creation_input_tokens;
                }
                const cc = obj(u.cache_creation);
                if (typeof cc?.ephemeral_1h_input_tokens === "number" && cc.ephemeral_1h_input_tokens > 0) {
                  cacheWriteLongTokens = cc.ephemeral_1h_input_tokens;
                  partial.cacheWriteLongTokens = cc.ephemeral_1h_input_tokens;
                }
              }
            } else if (eventType === "message_stop") {
              stopped = true;
              break;
            } else if (eventType === "error" || typeof eventType !== "string") {
              // An `event: error` with `{}` or `{ type: "error", error: { type, message } }`.
              const errObj = obj(event.error);
              const errType = typeof errObj?.type === "string" ? errObj.type : undefined;
              const errMsg = typeof errObj?.message === "string" ? errObj.message : undefined;
              throw new AnthropicApiError(undefined, errType, errMsg);
            }
          }
          if (!stopped) throw droppedReply("could not read the model's reply: the stream ended early");
          reading = false;
        } catch (error) {
          throw reading && !request.signal?.aborted ? brokenOff(error) : error;
        }

        const dropped: Record<string, number> = {};
        for (const t of transformations)
          if (t.type === "thinking_dropped" && t.reason) dropped[t.reason] = (dropped[t.reason] ?? 0) + 1;
        const blocks: ContentBlock[] = [];
        for (const entry of states) {
          if (!entry) continue;
          const b = entry.block;
          if (b.type === "text") blocks.push({ type: "text", text: entry.text });
          else if (b.type === "tool_use")
            blocks.push({
              type: "tool_use",
              id: String(b.id ?? ""),
              name: String(b.name ?? ""),
              input: (b.input ?? {}) as Record<string, unknown>,
            });
          else blocks.push({ type: "opaque", provider: id, data: b });
        }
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
          model,
          stopReason: answer ? "end_turn" : mapStopReason(stopReason),
          usage: {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            ...(cacheWriteLongTokens > 0 ? { cacheWriteLongTokens } : {}),
          },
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
            const http = options.fetch ?? globalThis.fetch;
            try {
              const res = await fetchAnthropic(
                http,
                `${endpointOf()}/v1/messages/count_tokens`,
                {
                  method: "POST",
                  headers: headersOf(apiKey, workspaceId, [], "application/json"),
                  body: JSON.stringify({
                    model: request.model,
                    system: toSystem(request),
                    messages: toMessageParams(request.messages, id),
                    ...(request.tools && request.tools.length > 0 ? { tools: toTools(request.tools, true) } : {}),
                  }),
                },
                maxRetries,
              );
              if (!res.ok) throw await httpFailure(res);
              const result = (await res.json()) as { input_tokens: number };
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

/** The system's breakpoints: what is left after the automatic one, the stable tools' one and the history's. */
const room = (request: ModelRequest) => ({
  control: cacheControl(request),
  max:
    MAX_BREAKPOINTS -
    1 -
    (request.tools?.some((t) => t.stable) ? 1 : 0) -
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
    return [{ type: "text", text: request.system, cache_control: control }];
  }
  const blocks = request.system.filter((b) => b.text.length > 0);
  const marked = blocks.filter((b) => b.cache);
  const kept = new Set(breakpoints ? marked.slice(Math.max(0, marked.length - breakpoints.max)) : marked);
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

/** A 400 about the thinking sent back (a signature it can't verify, a block out of place): worth a call without it. */
const refusesThinking = (error: unknown) =>
  error instanceof AnthropicApiError && error.status === 400 && /thinking|signature/i.test(error.rawMessage ?? "");

function mapStopReason(reason: string | null): StopReason {
  if (reason === "end_turn" || reason === "max_tokens" || reason === "refusal" || reason === "tool_use") return reason;
  return "other";
}

/** What the API said about a refused request. */
function saidIn(error: AnthropicApiError) {
  return (error.rawMessage && shortSaid(error.rawMessage)) || undefined;
}

/**
 * A failure inside a reply under way: the connection, a stream that ends early or garbled, or Anthropic's own server
 * (`api_error`, `overloaded_error`) with no status, becomes a reply that broke off (`ProviderError.dropped`). A refusal
 * it names, and a tool input the model sampled wrong, stay as they are.
 */
function brokenOff(error: unknown): unknown {
  if (error instanceof ProviderError || error instanceof AbortRequestError) return error;
  if (error instanceof AnthropicApiError) {
    const serverSide = !error.type || error.type === "api_error" || error.type === "overloaded_error";
    if (error.status !== undefined || !serverSide) return error;
  } else if (error instanceof ToolJsonParseError) return error;
  const mapped = toProviderError(error);
  return droppedReply(mapped.message, mapped.said);
}

function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof AbortRequestError || (error instanceof Error && error.name === "AbortError"))
    return new ProviderError("request aborted", false);
  if (error instanceof AnthropicApiError) {
    const status = error.status;
    const said = saidIn(error);
    // Most specific first: rate limits and server errors are worth retrying, bad requests and auth are not.
    if (status === 429) return new ProviderError("rate limited by provider", true, 429);
    if (status === 401) return new ProviderError("invalid provider API key", false, 401);
    if (status === 403) return deniedError(error.type, said);
    if (status !== undefined && status >= 500) return new ProviderError("provider error", true, status);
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
  if (error instanceof SyntaxError) {
    return new ProviderError(`could not read the model's reply: ${error.message}`, true);
  }
  return new ProviderError(error instanceof Error ? error.message : String(error), false);
}
