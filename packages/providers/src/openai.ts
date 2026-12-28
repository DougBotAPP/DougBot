import type {
  FunctionTool,
  Response as OpenAIResponse,
  ResponseFunctionCallOutputItem,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { MODEL_CATALOG } from "./catalog";
import {
  DEFAULT_MAX_RETRIES,
  isAbortError,
  parseRetryAfterMs,
  retrySleepDelayMs,
  sleepWithAbort,
  sseEvents,
} from "./sse";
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

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/**
 * OpenAI over the Responses API, streaming directly over `fetch` + SSE with bounded fast transient retry (no runtime
 * `openai` SDK instantiation or multi-minute `Retry-After` sleeps blocking engine failover).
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
  const http = options.fetch ?? fetch;
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const endpoint = `${(options.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}/responses`;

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
        const payload = JSON.stringify({
          model: request.model,
          ...prompt(request, session, { id, muse }),
          max_output_tokens: request.maxTokens,
          store: false,
          include: ["reasoning.encrypted_content"],
          stream: true,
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
        });
        const headers: Record<string, string> = {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(organization ? { "openai-organization": organization } : {}),
          ...(project ? { "openai-project": project } : {}),
        };

        let bodyStream: ReadableStream<Uint8Array> | undefined;
        let lastError: ProviderError | undefined;
        let sleptMs = 0;

        for (let attempt = 0; ; attempt++) {
          if (request.signal?.aborted) throw new ProviderError("request aborted", false);
          let current: Response;
          try {
            current = await http(endpoint, {
              method: "POST",
              headers,
              body: payload,
              signal: request.signal,
            });
          } catch (err) {
            if (request.signal?.aborted || isAbortError(err)) throw new ProviderError("request aborted", false);
            const networkError =
              err instanceof Error && err.name === "TimeoutError"
                ? new ProviderError("provider timed out", true)
                : new ProviderError("could not reach provider", true);
            const delayMs = attempt < maxRetries ? retrySleepDelayMs(attempt, sleptMs, undefined) : null;
            if (delayMs === null) throw networkError;
            await sleepWithAbort(delayMs, request.signal);
            sleptMs += delayMs;
            continue;
          }

          if (current.ok && current.body) {
            bodyStream = current.body;
            break;
          }

          // Guard against scripted test transports that return the same consumed Response instance across retries.
          if (current.bodyUsed && lastError) throw lastError;

          if (current.ok && !current.body) {
            throw droppedReply("could not read the model's reply: empty response body");
          }

          const now = Date.now();
          const rawText = await current.text().catch(() => "");
          const apiError = responseToAPIError(current.status, rawText);
          const mapped = openAIError(apiError);
          const retryAfterMs = parseRetryAfterMs(current.headers, now);
          if (mapped.retryable && mapped.status === 429 && retryAfterMs !== undefined && retryAfterMs > 0) {
            mapped.retryNotBefore = now + retryAfterMs;
          }
          lastError = mapped;

          const serverForbidsRetry = current.headers.get("x-should-retry") === "false";
          const canRetry =
            attempt < maxRetries &&
            !serverForbidsRetry &&
            isRetryableOpenAIStatus(current.status, mapped) &&
            !request.signal?.aborted;
          const delayMs = canRetry ? retrySleepDelayMs(attempt, sleptMs, retryAfterMs) : null;
          if (delayMs === null) throw mapped;
          await sleepWithAbort(delayMs, request.signal);
          sleptMs += delayMs;
        }

        reading = true;
        const completedOutput = new Map<number, ResponseOutputItem>();
        let finalResponse: OpenAIResponse | undefined;

        for await (const frame of sseEvents(bodyStream)) {
          if (frame.data === "[DONE]") break;
          const raw = JSON.parse(frame.data) as Record<string, unknown>;
          if (frame.event === "error" || raw.type === "error" || (raw.error && typeof raw.error === "object")) {
            const errObj = raw.error && typeof raw.error === "object" ? raw.error : raw;
            const message =
              typeof (errObj as { message?: unknown }).message === "string"
                ? (errObj as { message: string }).message
                : undefined;
            throw new ResponsesAPIError(undefined, errObj, message);
          }

          const event = raw as unknown as ResponseStreamEvent;
          const type = typeof raw.type === "string" ? raw.type : "";
          // An item added is the model at work: its reasoning streams nothing else here.
          if (type === "response.output_item.added" || type.endsWith(".delta")) onOutput?.();
          if (event.type === "response.output_text.delta") {
            partial.outputChars += event.delta.length;
            onDelta(event.delta);
          } else if (event.type === "response.function_call_arguments.delta") {
            partial.outputChars += event.delta.length;
          } else if (
            (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") &&
            typeof raw.delta === "string"
          ) {
            partial.outputChars += raw.delta.length;
            onReasoning?.(raw.delta);
          } else if (event.type === "response.output_item.done") {
            completedOutput.set(event.output_index, event.item);
          } else if (
            event.type === "response.completed" ||
            event.type === "response.incomplete" ||
            event.type === "response.failed"
          ) {
            finalResponse = event.response;
          }
        }

        // A stream that just ends hands back what it had so far: never a reply.
        if (!finalResponse || finalResponse.status === "in_progress" || finalResponse.status === "queued") {
          throw droppedReply("could not read the model's reply: the stream ended early");
        }
        // A failed response ends its stream cleanly: read as a reply, it would be an empty one that "worked".
        if (finalResponse.status === "failed") {
          throw new ResponsesAPIError(undefined, finalResponse.error ?? undefined, finalResponse.error?.message);
        }
        reading = false;
        const assembled = Array.isArray(finalResponse.output)
          ? finalResponse
          : ({
              ...finalResponse,
              output: [...completedOutput.entries()].sort(([a], [b]) => a - b).map(([, item]) => item),
            } as OpenAIResponse);
        return fromResponse(assembled, id);
      } catch (error) {
        const known = request.signal?.aborted ? new ProviderError("request aborted", false) : openAIError(error);
        const mapped = reading && !request.signal?.aborted ? brokenOff(error, known) : known;
        if (partial.outputChars > 0) mapped.partial = partial;
        throw mapped;
      }
    },
  };
}

/** Pre-stream HTTP statuses eligible for bounded fast retry; spent-quota 429s are rejected via `mapped.retryable`. */
const isRetryableOpenAIStatus = (status: number, mapped: ProviderError) =>
  status === 408 || status === 409 || (status === 429 && mapped.retryable) || (status >= 500 && status <= 599);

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

function fromResponse(response: OpenAIResponse, provider: string): ModelResult {
  const content: ContentBlock[] = [];
  let refused = false;
  for (const item of (response.output ?? []) as ResponseOutputItem[]) {
    if (item.type === "message") {
      for (const part of item.content ?? []) {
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

interface OpenAIErrorLike extends Error {
  status?: number;
  code?: string | number | null;
  error?: unknown;
}

/** Lightweight API error used by the direct-fetch Responses adapter (zero runtime `openai` SDK import). */
class ResponsesAPIError extends Error implements OpenAIErrorLike {
  readonly code: string | undefined;
  constructor(
    readonly status: number | undefined,
    readonly error: unknown,
    message?: string,
  ) {
    const obj = error && typeof error === "object" ? (error as { code?: unknown; message?: unknown }) : undefined;
    const msg =
      typeof obj?.message === "string"
        ? obj.message
        : message || (status ? `${status} status code (no body)` : "(no status code or body)");
    super(status && msg && !msg.startsWith(`${status} `) ? `${status} ${msg}` : msg);
    this.name = "ResponsesAPIError";
    this.code = typeof obj?.code === "string" ? obj.code : undefined;
  }
}

function responseToAPIError(status: number, rawText: string): ResponsesAPIError {
  let parsed: unknown;
  try {
    parsed = rawText ? JSON.parse(rawText) : undefined;
  } catch {
    parsed = undefined;
  }
  const body =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { error?: unknown; message?: unknown; code?: unknown })
      : undefined;
  const errorObj =
    body?.error && typeof body.error === "object"
      ? body.error
      : body && (typeof body.message === "string" || typeof body.code === "string")
        ? body
        : undefined;
  const message =
    typeof (errorObj as { message?: unknown } | undefined)?.message === "string"
      ? (errorObj as { message: string }).message
      : !errorObj && rawText
        ? rawText
        : undefined;
  return new ResponsesAPIError(status, errorObj, message);
}

/** Checks an Error's prototype chain by class name so SDK errors from other adapters classify without a runtime import. */
function hasErrorClass(error: unknown, className: string): boolean {
  if (!(error instanceof Error)) return false;
  for (
    let proto: unknown = Object.getPrototypeOf(error);
    proto && proto !== Error.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    if ((proto as { constructor?: { name?: string } }).constructor?.name === className) return true;
  }
  return false;
}

function isAPIErrorLike(error: unknown): error is OpenAIErrorLike {
  return error instanceof ResponsesAPIError || hasErrorClass(error, "APIError");
}

/**
 * What an error body says. OpenRouter's own message is often only "Provider returned error": the upstream's words are
 * in `metadata.raw`.
 */
export function saidIn(error: { error?: unknown }) {
  const body = error.error as { message?: unknown; metadata?: { raw?: unknown } } | undefined;
  const upstream = upstreamWords(body?.metadata?.raw);
  return shortSaid(upstream || (typeof body?.message === "string" ? body.message : "")) || undefined;
}

/**
 * `mapped`, or, for a failure inside a reply under way that names no status and no refusal (the connection, a garbled
 * stream, the server's own `server_error`), the same words as a reply that broke off (`ProviderError.dropped`).
 */
export function brokenOff(error: unknown, mapped: ProviderError): ProviderError {
  if (error instanceof ProviderError || isAbortError(error) || hasErrorClass(error, "APIUserAbortError")) return mapped;
  if (mapped.status !== undefined) return mapped;
  const code = isAPIErrorLike(error) ? error.code : undefined;
  return code && code !== "server_error" ? mapped : droppedReply(mapped.message, mapped.said);
}

/**
 * An OpenAI Responses or SDK failure in the words every adapter uses (also OpenRouter's, which speaks through the
 * OpenAI SDK). A failure inside a stream arrives with no HTTP status, only its body's `code`, so the code decides
 * first. No credit is a 429 on OpenAI: it never passes by waiting.
 */
export function openAIError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (isAPIErrorLike(error)) {
    const code = typeof error.code === "string" ? error.code : undefined;
    if (code === "insufficient_quota") {
      const said = saidIn(error);
      const why = `no prepaid credit left at the provider (429 insufficient_quota)${said ? `: ${said}` : ""}`;
      return new ProviderError(why, false, error.status ?? 429, undefined, said);
    }
    if (error.status === undefined) {
      if (code === "rate_limit_exceeded") return new ProviderError("rate limited by provider", true, 429);
      if (code === "invalid_api_key") return new ProviderError("invalid provider API key", false, 401);
      if (code === "server_error") return new ProviderError("provider error", true);
    }
    if (hasErrorClass(error, "RateLimitError") || error.status === 429) {
      return new ProviderError("rate limited by provider", true, 429);
    }
    if (hasErrorClass(error, "AuthenticationError") || error.status === 401) {
      return new ProviderError("invalid provider API key", false, 401);
    }
    if (hasErrorClass(error, "PermissionDeniedError") || error.status === 403) {
      return deniedError(code, saidIn(error));
    }
    if (hasErrorClass(error, "InternalServerError") || (error.status !== undefined && error.status >= 500)) {
      return new ProviderError("provider error", true, error.status);
    }
    if (hasErrorClass(error, "APIConnectionTimeoutError")) return new ProviderError("provider timed out", true);
    if (hasErrorClass(error, "APIConnectionError")) return new ProviderError("could not reach provider", true);
    if (hasErrorClass(error, "APIUserAbortError")) return new ProviderError("request aborted", false);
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
  if (isAbortError(error)) return new ProviderError("request aborted", false);
  if (error instanceof Error && error.name === "TimeoutError") return new ProviderError("provider timed out", true);
  if ((error instanceof Error && hasErrorClass(error, "OpenAIError")) || error instanceof SyntaxError) {
    return new ProviderError(`could not read the model's reply: ${error.message}`, true);
  }
  return new ProviderError(error instanceof Error ? error.message : String(error), false);
}
