import { PROVIDERS, type ProviderInfo } from "./catalog";
import { createCommandCodeProvider } from "./commandcode";
import type { EndpointStyle } from "./custom";
import { createGeminiProvider } from "./gemini";
import { createMuseProvider } from "./muse";
import { createOpenAIProvider } from "./openai";
import { createOpenDesignProvider } from "./opendesign";
import { createOpenRouterProvider } from "./openrouter";
import { type Endpoint, type ModelProvider, ProviderError } from "./types";

export * from "./bytes";
export * from "./catalog";
export * from "./commandcode";
export * from "./context-limits";
export type { EndpointStyle } from "./custom";
export * from "./embeddings";
export * from "./gemini";
export * from "./key-check";
export * from "./model-feed";
export * from "./muse";
export * from "./openai";
export * from "./opendesign";
export * from "./openrouter";
export * from "./plan-prices";
export * from "./types";

type AnthropicProviderOptions = Parameters<typeof import("./anthropic").createAnthropicProvider>[0];
type CustomProviderOptions = Parameters<typeof import("./custom").createCustomProvider>[0];

let anthropicMod: Promise<typeof import("./anthropic")> | null = null;
const loadAnthropic = () =>
  (anthropicMod ??= import("./anthropic").catch((err) => {
    anthropicMod = null;
    throw err;
  }));

/** Lazy wrapper around `./anthropic` so `@anthropic-ai/sdk` is only parsed on first Anthropic call. */
export function createAnthropicProvider(options: AnthropicProviderOptions = {}): ModelProvider {
  const id = options.id ?? "anthropic";
  let inner: Promise<ModelProvider> | null = null;
  const get = () =>
    (inner ??= loadAnthropic()
      .then((m) => m.createAnthropicProvider(options))
      .catch((err) => {
        inner = null;
        throw err;
      }));
  return {
    id,
    async stream(request, streamOptions) {
      return (await get()).stream(request, streamOptions);
    },
    ...(options.compat
      ? {}
      : {
          async countTokens(request, tokenOptions) {
            const p = await get();
            if (!p.countTokens) throw new Error("Anthropic provider missing countTokens");
            return p.countTokens(request, tokenOptions);
          },
        }),
  };
}

let customMod: Promise<typeof import("./custom")> | null = null;
const loadCustom = () =>
  (customMod ??= import("./custom").catch((err) => {
    customMod = null;
    throw err;
  }));

export const ENDPOINT_STYLES = ["openai", "anthropic"] as const satisfies readonly EndpointStyle[];
export const ENDPOINT_REPLY_MAX_BYTES = 32_000_000;
export const ENDPOINT_CALL_TIMEOUT_MS = 20 * 60_000;

const MAX_LISTED = 500;
const MODEL_ID = /^[\w.:/@+-]{1,200}$/;
const asObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export function parseEndpointModels(body: unknown): { id: string; label?: string }[] {
  const root = asObj(body);
  const rows = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : [];
  const seen = new Set<string>();
  const out: { id: string; label?: string }[] = [];
  for (const row of rows) {
    const r = asObj(row);
    const id = r && [r.id, r.model, r.name].find((v): v is string => typeof v === "string");
    if (!id || !MODEL_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = r.display_name;
    out.push({ id, ...(typeof name === "string" && name.trim() && name.length <= 120 ? { label: name.trim() } : {}) });
    if (out.length >= MAX_LISTED) break;
  }
  return out;
}

export async function listEndpointModels(
  endpoint: Endpoint,
  apiKey: string,
  http: typeof fetch,
): Promise<{ id: string; label?: string }[]> {
  return (await loadCustom()).listEndpointModels(endpoint, apiKey, http);
}

export function boundedFetch(
  http: typeof fetch = fetch,
  limits = { maxBytes: ENDPOINT_REPLY_MAX_BYTES, timeoutMs: ENDPOINT_CALL_TIMEOUT_MS },
): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const timeout = AbortSignal.timeout(limits.timeoutMs);
    const res = await http(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    if (!res.body) return res;
    let total = 0;
    const body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > limits.maxBytes) controller.error(new ProviderError("the endpoint's reply is too large", false));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
}

export const withHeaders = (http: typeof fetch, headers: Record<string, string>): typeof fetch =>
  ((input: string | URL | Request, init: RequestInit = {}) => {
    const merged = new Headers(init.headers);
    for (const [name, value] of Object.entries(headers)) merged.set(name, value);
    return http(input, { ...init, headers: merged });
  }) as typeof fetch;

export function endpointHeaders(baseURL: string, session: string, version = "dev"): Record<string, string> | null {
  let host: string;
  try {
    host = new URL(baseURL).hostname.toLowerCase();
  } catch {
    return null;
  }
  return host === "opencode.ai" || host.endsWith(".opencode.ai")
    ? { "user-agent": `agentes.chat/${version}`, "x-opencode-session": session }
    : null;
}

export function createCustomProvider(options: CustomProviderOptions = {}): ModelProvider {
  let inner: Promise<ModelProvider> | null = null;
  const get = () =>
    (inner ??= loadCustom()
      .then((m) => m.createCustomProvider(options))
      .catch((err) => {
        inner = null;
        throw err;
      }));
  return {
    id: "custom",
    async stream(request, streamOptions) {
      return (await get()).stream(request, streamOptions);
    },
  };
}

function lazyProvider(id: string, build: () => ModelProvider): ModelProvider {
  let instance: ModelProvider | null = null;
  const get = () => (instance ??= build());
  return {
    id,
    stream(request, streamOptions) {
      return get().stream(request, streamOptions);
    },
  };
}

/**
 * One adapter per entry of `PROVIDERS`, by the protocol it speaks: the server's defaults (modules may replace any).
 * `endpointFetch`: how calls reach workspaces' own endpoints (the server's guarded fetch on agentes.chat Cloud);
 * `version`: this server's, in the User-Agent an endpoint that asks for one gets.
 */
export function createModelProviders(
  options: { endpointFetch?: typeof fetch; version?: string } = {},
): Record<string, ModelProvider> {
  return Object.fromEntries(
    (Object.entries(PROVIDERS) as [string, ProviderInfo][]).map(([id, p]) => [
      id,
      p.protocol === "chat"
        ? lazyProvider(id, () => createOpenRouterProvider({ compatible: { id, baseURL: p.baseURL ?? "" } }))
        : p.protocol === "custom"
          ? createCustomProvider({ fetch: options.endpointFetch, version: options.version })
          : p.protocol === "openai"
            ? lazyProvider(id, () => createOpenAIProvider())
            : p.protocol === "gemini"
              ? lazyProvider(id, () => createGeminiProvider())
              : p.protocol === "openrouter"
                ? lazyProvider(id, () => createOpenRouterProvider())
                : p.protocol === "commandcode"
                  ? lazyProvider(id, () => createCommandCodeProvider())
                  : p.protocol === "opendesign"
                    ? lazyProvider(id, () => createOpenDesignProvider())
                    : p.protocol === "muse"
                      ? lazyProvider(id, () => createMuseProvider())
                      : createAnthropicProvider({ id, baseURL: p.baseURL, compat: p.compat }),
    ]),
  );
}
