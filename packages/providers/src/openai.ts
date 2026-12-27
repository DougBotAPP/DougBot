import type OpenAI from "openai";
import type {
  FunctionTool,
  Response,
  ResponseFunctionCallOutputItem,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { MODEL_CATALOG } from "./catalog";
import { initialUsage } from "./stream-usage";
import {
  type ContentBlock,
  deniedError,
  droppedReply,
  laidOut,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type ModelResult,
  oneShot,
  PDF_MEDIA_TYPE,
  ProviderError,
  type StopReason,
  shortSaid,
  stableToolsFirst,
  systemText,
  type ToolImage,
  textOf,
} from "./types";

let openaiSdk: Promise<typeof OpenAI> | null = null;
let openaiCtor: typeof OpenAI | null = null;

/** Lazily loads `openai` on first OpenAI/OpenRouter call so cold boot skips parsing the SDK. */
export function loadOpenAI(): Promise<typeof OpenAI> {
  if (openaiCtor) return Promise.resolve(openaiCtor);
  openaiSdk ??= import("openai").then(
    (m) => {
      openaiCtor = m.default;
      return m.default;
    },
    (error) => {
      openaiSdk = null;
      throw error;
    },
  );
  return openaiSdk;
}

export type OpenAIErrorKind =
  | "OpenAIError"
  | "APIError"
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

/** Matches OpenAI SDK error classes without requiring the `openai` package to be eagerly imported. */
export function isOpenAIError<K extends OpenAIErrorKind>(
  error: unknown,
  kind: K,
): error is InstanceType<(typeof OpenAI)[K]> {
  if (openaiCtor) return error instanceof openaiCtor[kind];
  return error instanceof Error && hasProtoName(error, "OpenAIError") && hasProtoName(error, kind);
}

/**
 * OpenAI over the Responses API, streaming. A client per call with the
 * org's key (and optional organization/project headers).
 *
 * - System prompt → a first `developer` message with cache breakpoints after its blocks marked `cache`
 *   (`cachesAtBreakpoints`), `instructions` on the models before them; messages and tool round trips → input
 *   items (`function_call` / `function_call_output`), mapped from the neutral
 *   `tool_use` / `tool_result` blocks.
 * - Prompt cache: on GPT-5.6 and later, written at the breakpoints and at the latest message, kept 30 minutes; a call
 *   on its own (`oneShot`) writes its system alone. Before them the cache is automatic, and the conversation's
 *   `prompt_cache_key` sends its calls where it is. How long those keep it is the organization's own data policy
 *   (`prompt_cache_retention`): never overridden here.
 * - Stateless (`store: false`) with `reasoning.encrypted_content` included:
 *   reasoning items come back as `opaque` blocks and are replayed unchanged
 *   in tool loops. Blocks from other providers are dropped.
 * - `outputSchema` → `text.format` JSON Schema (strict); `effort` →
 *   `reasoning.effort` on reasoning models (`none` only on one that can
 *   turn reasoning off, `low` on the others).
 * - Usage: `input_tokens` includes cached and cache-write tokens; we split
 *   them so each is priced at its own rate.
 * - Mid-stream failures carry what was received (`ProviderError.partial`).
 *
 * `muse`: Meta's Responses API instead (`muse.ts`), where it differs from OpenAI's.
 */
export function createOpenAIProvider(
  options: {
    /** The provider it answers as, which its replayed reasoning is kept under. */
    id?: string;
    baseURL?: string;
    muse?: boolean;
    maxRetries?: number;
    /** Tests only: scripted transport. */
    fetch?: typeof fetch;
  } = {},
): ModelProvider {
  const id = options.id ?? "openai";
  const muse = options.muse ?? false;
  const client = async (apiKey: string, organization?: string, project?: string) => {
    const OpenAICtor = await loadOpenAI();
    return new OpenAICtor({
      apiKey,
      baseURL: options.baseURL,
      maxRetries: options.maxRetries ?? 2,
      fetch: options.fetch,
      organization: organization ?? null,
      project: project ?? null,
    });
  };

  return {
    id,
    async stream(
      input,
      { apiKey, organization, project, session, onDelta, onReasoning, onOutput },
    ): Promise<ModelResult> {
      const request = laidOut(input);
      const partial = initialUsage();
      const info = MODEL_CATALOG[request.model];
      const effort = muse
        ? museEffort(request.effort)
        : request.effort === "none" && info?.leastThinking !== "off"
          ? "low"
          : request.effort;
      /** OpenAI took the call and its reply is being read: what fails now broke the reply off. */
      let reading = false;
      try {
        const sdk = await loadOpenAI();
        const stream = (await client(apiKey, organization, project)).responses.stream(
          {
            model: request.model,
            ...prompt(request, session, { id, muse }),
            max_output_tokens: request.maxTokens,
            store: false,
            include: ["reasoning.encrypted_content"],
            ...(request.tools && request.tools.length > 0 ? { tools: toTools(request) } : {}),
            ...(request.outputSchema
              ? {
                  text: {
                    format: {
                      type: "json_schema" as const,
                      name: "output",
                      schema: request.outputSchema,
                      strict: true,
                    },
                  },
                }
              : {}),
            ...(info?.reasoning && effort
              ? { reasoning: { effort, ...(onReasoning ? { summary: "auto" as const } : {}) } }
              : {}),
          },
          { signal: request.signal },
        );
        stream.on("connect", () => {
          reading = true;
        });
        stream.on("event", (event: ResponseStreamEvent) => {
          // An item added is the model at work: its reasoning streams nothing else here.
          if (event.type === "response.output_item.added" || event.type.endsWith(".delta")) onOutput?.();
          if (event.type === "response.output_text.delta") {
            partial.outputChars += event.delta.length;
            onDelta(event.delta);
          } else if (event.type === "response.function_call_arguments.delta") {
            partial.outputChars += event.delta.length;
          } else if (
            (event.type === "response.reasoning_summary_text.delta" ||
              event.type === "response.reasoning_text.delta") &&
            typeof (event as { delta?: unknown }).delta === "string"
          ) {
            const delta = (event as { delta: string }).delta;
            partial.outputChars += delta.length;
            onReasoning?.(delta);
          }
        });
        const response = await stream.finalResponse();
        // A failed response ends its stream cleanly: read as a reply, it would be an empty one that "worked".
        if (response.status === "failed") {
          throw new sdk.APIError(undefined, response.error ?? undefined, response.error?.message, undefined);
        }
        // A stream that just ends hands back what it had so far: never a reply.
        if (response.status === "in_progress" || response.status === "queued")
          throw droppedReply("could not read the model's reply: the stream ended early");
        return fromResponse(response as unknown as Response, id);
      } catch (error) {
        const known = openAIError(error);
        const mapped = reading && !request.signal?.aborted ? brokenOff(error, known) : known;
        if (partial.outputChars > 0) mapped.partial = partial;
        throw mapped;
      }
    },
  };
}

/**
 * GPT-5.6 and later cache at breakpoints, and since GPT-6.2 `instructions` are read after the conversation and billed
 * whole on every call: their system goes in a first `developer` message. Ids with or without `openai/` (OpenRouter's).
 */
export function cachesAtBreakpoints(model: string): boolean {
  const version = /^~?(?:openai\/)?gpt-(\d+)(?:\.(\d+))?/.exec(model);
  if (!version) return false;
  const major = Number(version[1]);
  return major > 5 || (major === 5 && Number(version[2] ?? 0) >= 6);
}

/** OpenAI writes the cache at four places per call at most, one of them its own at the latest message. */
const OWN_BREAKPOINTS = 3;

const inputText = (text: string, cache: boolean | undefined) => ({
  type: "input_text" as const,
  text,
  ...(cache ? { prompt_cache_breakpoint: { mode: "explicit" as const } } : {}),
});

/**
 * Muse always thinks (`none` is a 400): `minimal` is its least. Asked for nothing, Ember and Wonder think at `max`, so
 * the call asks for `high`, the default Meta gives Spark.
 */
const museEffort = (effort: ModelRequest["effort"]) => (effort === "none" ? "minimal" : (effort ?? "high"));

/** Who reads the input: the provider its replayed reasoning belongs to, and whether that is Muse. */
interface Reader {
  id: string;
  muse: boolean;
}

/** The system and the conversation, laid out for the model's cache. */
function prompt(request: ModelRequest, session: string | undefined, reader: Reader) {
  if (!cachesAtBreakpoints(request.model))
    return {
      instructions: systemText(request.system),
      input: toInput(request.messages, false, reader),
      ...(session ? { prompt_cache_key: session } : {}),
    };
  const blocks = (typeof request.system === "string" ? [{ text: request.system, cache: true }] : request.system).filter(
    (b) => b.text.length > 0,
  );
  // The history's end takes one of them; the system's latest ones the rest.
  const marked = blocks.flatMap((b, i) => (b.cache ? [i] : [])).slice(-(OWN_BREAKPOINTS - 1));
  const system: ResponseInputItem[] =
    blocks.length > 0
      ? [{ role: "developer", content: blocks.map((b, i) => inputText(b.text, marked.includes(i))) }]
      : [];
  return {
    input: [...system, ...toInput(request.messages, true, reader)],
    ...(oneShot(request, session) ? { prompt_cache_options: { mode: "explicit" as const } } : {}),
  };
}

function toTools(request: ModelRequest): FunctionTool[] {
  return stableToolsFirst(request.tools ?? []).map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
    strict: false,
  }));
}

/**
 * What Muse refuses in a replayed reply (dev.meta.ai/docs/protocols/responses, a 400): text before a tool call that
 * isn't marked `commentary`, and a reasoning item with no text or tool call after it.
 */
function museReply(content: ContentBlock[], at: number) {
  const after = content.slice(at + 1);
  return {
    commentary: after.some((b) => b.type === "tool_use"),
    dangling: !after.some((b) => b.type === "tool_use" || b.type === "text"),
  };
}

function attachment({ mediaType, name, data }: ToolImage): ResponseFunctionCallOutputItem {
  const url = `data:${mediaType};base64,${data}`;
  return mediaType === PDF_MEDIA_TYPE
    ? { type: "input_file", filename: name ?? "file.pdf", file_data: url }
    : { type: "input_image", image_url: url, detail: "auto" };
}

/** `breakpoints`: the history's end (a user text marked `cache`, `laidOut`) carries one. */
function toInput(messages: ModelMessage[], breakpoints: boolean, reader: Reader): ResponseInputItem[] {
  const items: ResponseInputItem[] = [];
  for (const m of messages) {
    if (typeof m.content === "string") {
      items.push({ role: m.role, content: m.content });
      continue;
    }
    for (const [at, b] of m.content.entries()) {
      if (b.type === "text" && reader.muse && m.role === "assistant" && museReply(m.content, at).commentary)
        items.push({ role: "assistant", content: b.text, phase: "commentary" });
      else if (b.type === "text")
        items.push({
          role: m.role,
          content: breakpoints && b.cache && m.role === "user" ? [inputText(b.text, true)] : b.text,
        });
      else if (b.type === "tool_use")
        items.push({ type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) });
      else if (b.type === "tool_result") {
        const text = b.isError ? `ERROR: ${b.content}` : b.content;
        items.push({
          type: "function_call_output",
          call_id: b.toolUseId,
          output: b.images?.length ? [inputText(text, false), ...b.images.map(attachment)] : text,
        });
      } else if (b.type === "opaque" && b.provider === reader.id) {
        if (!(reader.muse && museReply(m.content, at).dangling)) items.push(b.data as unknown as ResponseInputItem);
      }
      // Opaque blocks of another provider (e.g. Anthropic thinking) can't be replayed here.
    }
  }
  return items;
}

function fromResponse(response: Response, provider: string): ModelResult {
  const content: ContentBlock[] = [];
  let refused = false;
  for (const item of response.output as ResponseOutputItem[]) {
    if (item.type === "message") {
      for (const part of item.content) {
        if (part.type === "output_text") content.push({ type: "text", text: part.text });
        else if (part.type === "refusal") refused = true;
      }
    } else if (item.type === "function_call") {
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(item.arguments || "{}") as Record<string, unknown>;
      } catch {
        input = {};
      }
      content.push({ type: "tool_use", id: item.call_id, name: item.name, input });
    } else if (item.type === "reasoning") {
      content.push({ type: "opaque", provider, data: item as unknown as Record<string, unknown> });
    }
  }
  const usage = response.usage;
  const cached = usage?.input_tokens_details?.cached_tokens ?? 0;
  const written = (usage?.input_tokens_details as { cache_write_tokens?: number } | undefined)?.cache_write_tokens ?? 0;
  const stopReason: StopReason = refused
    ? "refusal"
    : content.some((b) => b.type === "tool_use")
      ? "tool_use"
      : response.status === "incomplete" && response.incomplete_details?.reason === "max_output_tokens"
        ? "max_tokens"
        : response.status === "completed"
          ? "end_turn"
          : "other";
  return {
    text: textOf(content),
    content,
    model: response.model,
    stopReason,
    usage: {
      inputTokens: Math.max(0, (usage?.input_tokens ?? 0) - cached - written),
      outputTokens: usage?.output_tokens ?? 0,
      cacheReadTokens: cached,
      cacheWriteTokens: written,
    },
  };
}

/**
 * What an upstream's raw error says: its text, or the message of its JSON body. Nothing else of a body or a page is
 * shown: a validation error can carry the request back, system prompt included.
 */
function upstreamWords(raw: unknown) {
  if (typeof raw !== "string") return "";
  if (!/^\s*[{[<]/.test(raw)) return raw;
  try {
    const body = JSON.parse(raw) as { message?: unknown; error?: { message?: unknown } } | null;
    const message = body?.error?.message ?? body?.message;
    return typeof message === "string" ? message : "";
  } catch {
    return "";
  }
}

/**
 * What an error body says. OpenRouter's own message is often only "Provider returned error": the upstream's words are
 * in `metadata.raw`.
 */
export function saidIn(error: InstanceType<typeof OpenAI.APIError>) {
  const body = error.error as { message?: unknown; metadata?: { raw?: unknown } } | undefined;
  const upstream = upstreamWords(body?.metadata?.raw);
  return shortSaid(upstream || (typeof body?.message === "string" ? body.message : "")) || undefined;
}

/**
 * `mapped`, or, for a failure inside a reply under way that names no status and no refusal (the connection, a garbled
 * stream, the server's own `server_error`), the same words as a reply that broke off (`ProviderError.dropped`).
 */
export function brokenOff(error: unknown, mapped: ProviderError): ProviderError {
  if (error instanceof ProviderError || isOpenAIError(error, "APIUserAbortError")) return mapped;
  if (mapped.status !== undefined) return mapped;
  const code = isOpenAIError(error, "APIError") ? error.code : undefined;
  return code && code !== "server_error" ? mapped : droppedReply(mapped.message, mapped.said);
}

/**
 * An OpenAI SDK failure in the words every adapter uses (also OpenRouter's, which speaks through this SDK). A failure
 * inside a stream arrives as a plain `APIError` with no status, only its body's `code`, so the code decides first. No
 * credit is a 429 on OpenAI: it never passes by waiting.
 */
export function openAIError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (isOpenAIError(error, "APIError")) {
    if (error.code === "insufficient_quota") {
      const said = saidIn(error);
      const why = `no prepaid credit left at the provider (429 insufficient_quota)${said ? `: ${said}` : ""}`;
      return new ProviderError(why, false, error.status ?? 429, undefined, said);
    }
    if (error.status === undefined) {
      if (error.code === "rate_limit_exceeded") return new ProviderError("rate limited by provider", true, 429);
      if (error.code === "invalid_api_key") return new ProviderError("invalid provider API key", false, 401);
      if (error.code === "server_error") return new ProviderError("provider error", true);
    }
  }
  if (isOpenAIError(error, "RateLimitError")) return new ProviderError("rate limited by provider", true, 429);
  if (isOpenAIError(error, "AuthenticationError")) return new ProviderError("invalid provider API key", false, 401);
  if (isOpenAIError(error, "PermissionDeniedError")) return deniedError(error.code, saidIn(error));
  if (isOpenAIError(error, "InternalServerError")) return new ProviderError("provider error", true, error.status);
  if (isOpenAIError(error, "APIConnectionTimeoutError")) return new ProviderError("provider timed out", true);
  if (isOpenAIError(error, "APIConnectionError")) return new ProviderError("could not reach provider", true);
  if (isOpenAIError(error, "APIUserAbortError")) return new ProviderError("request aborted", false);
  if (isOpenAIError(error, "APIError")) {
    const what = [error.status ?? "?", error.code].filter(Boolean).join(" ");
    const said = saidIn(error);
    return new ProviderError(
      `provider rejected the request (${what})${said ? `: ${said}` : ""}`,
      false,
      error.status,
      undefined,
      said,
    );
  }
  if (isOpenAIError(error, "OpenAIError") || error instanceof SyntaxError) {
    return new ProviderError(`could not read the model's reply: ${error.message}`, true);
  }
  return new ProviderError(error instanceof Error ? error.message : String(error), false);
}
