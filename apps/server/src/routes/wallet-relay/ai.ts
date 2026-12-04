import { chargeRelayHouseAi, HOUSE_AI_MODEL, isUuid, relayWalletKey } from "@dougbot/engine";
import {
  costNanoUsd,
  isKnownModel,
  OPENROUTER_API,
  PROVIDERS,
  type ProviderInfo,
  usdToNanoUsd,
} from "@dougbot/providers";
import type { Context, MiddlewareHandler } from "hono";
import {
  payable,
  relayError,
  type WalletRelayDeps,
  type WalletRelayEnv,
  type WalletRelayHints,
  walletRelayRouter,
} from "./kit";

/**
 * The reserve AI and the navigator at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.5): `POST ai/house/…` and
 * `POST ai/navigator/…`. An installation's Model Gateway sends here what the provider's own adapter sends (DeepSeek's
 * Anthropic-style messages, OpenRouter's chat completions), with the relay as the adapter's address and the
 * installation's credentials as its API key. An adapter can't add a header, so the workspace that pays rides in the
 * path (`ai/house/<orgId>/v1/messages`). The relay checks the request's shape, pins its model and caps its size, checks
 * that the wallet can pay, calls the provider with the house key, passes its answer on as it comes (streaming included)
 * and, once the answer ended, charges what it reported: the reserve AI at its list price (`chargeRelayHouseAi`), the
 * navigator what OpenRouter said it cost (`charges.charge`). Nothing of a request or an answer is logged or stored.
 */
export interface WalletRelayAiDeps {
  /** The reserve AI's DeepSeek key (`HOUSE_AI_DEEPSEEK_KEY`); absent: `ai/house` serves nothing. */
  houseKey?: string | null;
  /** DeepSeek's Anthropic-style base; default the catalog's. */
  houseBaseUrl?: string;
  /** The navigator's OpenRouter key (`NAVIGATOR_OPENROUTER_KEY`); absent: `ai/navigator` serves nothing. */
  navigatorKey?: string | null;
  /** The OpenRouter models the navigator may run (`NAVIGATOR_MODELS`): any other is refused. */
  navigatorModels?: readonly string[];
  /** OpenRouter's base; default its API. */
  navigatorBaseUrl?: string;
}

/** What one installation may send here: sizes, output tokens and calls a minute, per service. */
export const WALLET_RELAY_AI_LIMITS = {
  house: { bodyBytes: 4 * 1024 * 1024, maxTokens: 64_000, perMinute: { limit: 120, windowMs: 60_000 } },
  navigator: { bodyBytes: 1024 * 1024, maxTokens: 8_000, perMinute: { limit: 240, windowMs: 60_000 } },
} as const;

/**
 * A navigator call whose cost OpenRouter didn't report and whose model this server can't price: charged at this
 * per-million-token price (US$ 2 in, US$ 8 out), above the navigator's fast models, so a call is never free.
 */
const UNPRICED_NAVIGATOR_NANO_PER_TOKEN = { input: 2_000, output: 8_000 } as const;

/** What OpenRouter answers with that the navigator never needs and could spend more: refused. */
const NAVIGATOR_REFUSED_FIELDS = ["models", "plugins", "web_search_options", "route", "preset"] as const;

const DEEPSEEK_BASE =
  (PROVIDERS as Record<string, ProviderInfo>).deepseek?.baseURL ?? "https://api.deepseek.com/anthropic";

/** The charges in flight after answers that ended (tests wait for them). */
const charging = new Set<Promise<unknown>>();
export const walletRelayAiSettled = () => Promise.all([...charging]).then(() => undefined);

const track = (p: Promise<unknown>) => {
  const quiet = p.catch(() => undefined);
  charging.add(quiet);
  void quiet.finally(() => charging.delete(quiet));
};

/** What `GET services` says of the reserve AI and the navigator: both priced by the token. */
export function walletRelayAiHints(deps: WalletRelayDeps): WalletRelayHints {
  const ai = deps.services?.ai;
  return {
    ...(ai?.houseKey ? { "house-ai": { model: HOUSE_AI_MODEL, unit: "token" } } : {}),
    ...(ai?.navigatorKey ? { navigator: { unit: "token" } } : {}),
  };
}

/** The workspace that pays, from the path (`ai/<service>/<orgId>/…`): 400 `invalid_org` without a uuid there. */
const orgFromPath: MiddlewareHandler<WalletRelayEnv> = async (c, next) => {
  const orgId = /\/ai\/(?:house|navigator)\/([^/]*)/.exec(c.req.path)?.[1] ?? "";
  if (!isUuid(orgId)) return relayError(c, 400, "invalid_org", "The path must name the workspace's uuid");
  c.set("orgId", orgId);
  c.set("wallet", relayWalletKey(c.get("installation").id, orgId));
  await next();
};

export function walletRelayAiRoutes(deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  const http = deps.fetch ?? fetch;
  app.use("/ai/house/*", orgFromPath);
  app.use("/ai/navigator/*", orgFromPath);

  app.post("/ai/house/:orgId/v1/messages", async (c) => {
    const slot = deps.services?.ai;
    if (!slot?.houseKey) return relayError(c, 404, "service_off", "This relay has no reserve AI");
    const limits = WALLET_RELAY_AI_LIMITS.house;
    const refused = await refusal(c, "house", limits);
    if (refused) return refused;
    const body = await jsonBody(c, limits.bodyBytes);
    if (body instanceof Response) return body;
    if (body.model !== HOUSE_AI_MODEL) return relayError(c, 400, "model", `Only ${HOUSE_AI_MODEL} answers here`);
    if (!Array.isArray(body.messages)) return relayError(c, 400, "invalid_request", "messages is required");
    capTokens(body, "max_tokens", limits.maxTokens);
    const broke = await payable(c);
    if (broke) return broke;

    const query = new URL(c.req.url).searchParams.get("beta") === "true" ? "?beta=true" : "";
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: body.stream ? "text/event-stream" : "application/json",
      "x-api-key": slot.houseKey,
      "anthropic-version": c.req.header("anthropic-version") ?? "2023-06-01",
    };
    const beta = c.req.header("anthropic-beta");
    if (beta) headers["anthropic-beta"] = beta;
    const upstream = await reach(
      http,
      `${(slot.houseBaseUrl ?? DEEPSEEK_BASE).replace(/\/+$/, "")}/v1/messages${query}`,
      headers,
      body,
      c.req.raw.signal,
    );
    if (!upstream?.body || unavailable(upstream.status)) {
      await upstream?.body?.cancel().catch(() => undefined);
      return relayError(c, 503, "house_ai_unavailable", "The reserve AI can't answer now", { retryable: true });
    }
    if (!upstream.ok) return passOn(upstream, upstream.body);

    const wallet = c.get("wallet");
    const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    const read = (u: unknown) => {
      if (!u || typeof u !== "object") return;
      const usage = u as Record<string, unknown>;
      const n = (k: string) =>
        typeof usage[k] === "number" && Number.isFinite(usage[k]) ? (usage[k] as number) : null;
      tokens.input = n("input_tokens") ?? tokens.input;
      tokens.cacheRead = n("cache_read_input_tokens") ?? tokens.cacheRead;
      tokens.cacheWrite = n("cache_creation_input_tokens") ?? tokens.cacheWrite;
      tokens.output = n("output_tokens") ?? tokens.output;
    };
    // A cache write is priced as input, as DeepSeek bills it (`chargeHouseAi`).
    const charge = () =>
      track(
        chargeRelayHouseAi(
          deps.db,
          deps.media,
          {
            id: crypto.randomUUID(),
            wallet,
            inputTokens: tokens.input + tokens.cacheWrite,
            cachedInputTokens: tokens.cacheRead,
            outputTokens: tokens.output,
          },
          deps.log,
        ),
      );
    return passOn(
      upstream,
      observe(
        upstream.body,
        isStream(upstream),
        (event) => {
          const e = event as { type?: string; message?: { usage?: unknown }; usage?: unknown };
          if (e.type === "message_start") read(e.message?.usage);
          else read(e.usage);
        },
        charge,
      ),
    );
  });

  app.post("/ai/navigator/:orgId/chat/completions", async (c) => {
    const slot = deps.services?.ai;
    if (!slot?.navigatorKey) return relayError(c, 404, "service_off", "This relay has no navigator");
    const limits = WALLET_RELAY_AI_LIMITS.navigator;
    const refused = await refusal(c, "navigator", limits);
    if (refused) return refused;
    const body = await jsonBody(c, limits.bodyBytes);
    if (body instanceof Response) return body;
    const model = typeof body.model === "string" ? body.model : "";
    if (!(slot.navigatorModels ?? []).includes(model))
      return relayError(c, 400, "model", "Only the navigator's models answer here", {
        models: slot.navigatorModels ?? [],
      });
    if (!Array.isArray(body.messages)) return relayError(c, 400, "invalid_request", "messages is required");
    if (NAVIGATOR_REFUSED_FIELDS.some((f) => f in body))
      return relayError(c, 400, "invalid_request", "The navigator's calls take no routing or plugins");
    capTokens(body, "max_tokens", limits.maxTokens);
    delete body.max_completion_tokens;
    // OpenRouter says what the call cost in its usage, which the charge reads.
    body.usage = { include: true };
    const broke = await payable(c);
    if (broke) return broke;

    const upstream = await reach(
      http,
      `${(slot.navigatorBaseUrl ?? OPENROUTER_API).replace(/\/+$/, "")}/chat/completions`,
      {
        "content-type": "application/json",
        accept: body.stream ? "text/event-stream" : "application/json",
        authorization: `Bearer ${slot.navigatorKey}`,
        "HTTP-Referer": "https://dougbot.app",
        "X-OpenRouter-Title": "DougBot",
      },
      body,
      c.req.raw.signal,
    );
    if (!upstream?.body || unavailable(upstream.status)) {
      await upstream?.body?.cancel().catch(() => undefined);
      return relayError(c, 503, "navigator_unavailable", "The navigator can't answer now", { retryable: true });
    }
    if (!upstream.ok) return passOn(upstream, upstream.body);

    const wallet = c.get("wallet");
    let usage: Record<string, unknown> | null = null;
    let answeredBy = model;
    const charge = () => {
      if (!usage) return;
      const cost = navigatorCost(answeredBy, model, usage);
      if (cost <= 0) return;
      track(deps.charges.charge({ wallet, service: "navigator", costNanoUsd: cost, key: crypto.randomUUID() }));
    };
    return passOn(
      upstream,
      observe(
        upstream.body,
        isStream(upstream),
        (event) => {
          const e = event as { usage?: unknown; model?: unknown };
          if (typeof e.model === "string" && e.model) answeredBy = e.model;
          if (e.usage && typeof e.usage === "object") usage = e.usage as Record<string, unknown>;
        },
        charge,
      ),
    );
  });

  return app;
}

/** The service's own limit per installation (§5 "Limits"); null when the call may go on. */
async function refusal(
  c: Context<WalletRelayEnv>,
  service: "house" | "navigator",
  limits: { bodyBytes: number; perMinute: { limit: number; windowMs: number } },
): Promise<Response | null> {
  const length = Number(c.req.header("content-length") ?? 0);
  if (length > limits.bodyBytes) return relayError(c, 413, "too_large", "This request is too large");
  const { rateLimiter } = c.get("deps");
  const allowed = await rateLimiter.consume(`wallet-relay:ai-${service}:${c.get("installation").id}`, limits.perMinute);
  if (allowed.allowed) return null;
  c.header("retry-after", String(Math.max(1, Math.ceil((allowed.resetAt.getTime() - Date.now()) / 1000))));
  return relayError(c, 429, "rate_limited", "Too many requests. Try again later", { retryable: true });
}

/** The request's JSON object, read to at most `cap` bytes; else the refusal to return. */
async function jsonBody(c: Context<WalletRelayEnv>, cap: number): Promise<Record<string, unknown> | Response> {
  const bytes = await readCapped(c.req.raw.body, cap);
  if (bytes === null) return relayError(c, 413, "too_large", "This request is too large");
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Said below.
  }
  return relayError(c, 400, "invalid_request", "The body must be a JSON object");
}

async function readCapped(body: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** An output cap above the relay's is brought down to it; a missing one is set to it. */
function capTokens(body: Record<string, unknown>, field: string, cap: number) {
  const asked = body[field];
  body[field] =
    typeof asked === "number" && Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), cap) : cap;
}

/** The provider called with the house key; null when it couldn't be reached. */
async function reach(
  http: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response | null> {
  try {
    return await http(url, { method: "POST", headers, body: JSON.stringify(body), signal });
  } catch {
    return null;
  }
}

/**
 * The house key can't answer: the provider failed, refused the key, or is past its limit. Never the installation's
 * fault, so it reads as an outage (503) and the installation's next step decides; a request the provider found wrong
 * (another 4xx) is passed on as it said.
 */
const unavailable = (status: number) => status >= 500 || status === 401 || status === 403 || status === 429;

const isStream = (res: Response) => (res.headers.get("content-type") ?? "").includes("text/event-stream");

function passOn(upstream: Response, body: ReadableStream<Uint8Array>): Response {
  const headers = new Headers();
  const type = upstream.headers.get("content-type");
  if (type) headers.set("content-type", type);
  if (type?.includes("text/event-stream")) headers.set("cache-control", "no-cache");
  return new Response(body, { status: upstream.status, headers });
}

/** Longest line of an answer the relay reads for its usage; a longer one is passed on unread. */
const MAX_LINE = 1024 * 1024;

/**
 * The provider's answer, passed on byte for byte, read as it goes: each event of a stream (`data:` lines) or the
 * whole JSON body goes to `onEvent`, and `onEnd` runs once when the answer ended, however it ended (done, broken off,
 * or the installation went away), so what the provider reported up to then is charged.
 */
function observe(
  body: ReadableStream<Uint8Array>,
  streamed: boolean,
  onEvent: (event: unknown) => void,
  onEnd: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let whole = "";
  let ended = false;
  const parse = (text: string) => {
    try {
      onEvent(JSON.parse(text));
    } catch {
      // Not JSON (`[DONE]`, a comment): nothing to read.
    }
  };
  const take = (text: string) => {
    if (!streamed) {
      if (whole.length + text.length <= 4 * MAX_LINE) whole += text;
      return;
    }
    pending += text;
    let nl = pending.indexOf("\n");
    while (nl >= 0) {
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      if (line.startsWith("data:")) parse(line.slice(5).trim());
      nl = pending.indexOf("\n");
    }
    if (pending.length > MAX_LINE) pending = "";
  };
  const end = () => {
    if (ended) return;
    ended = true;
    take(decoder.decode());
    if (streamed && pending.trim().startsWith("data:")) parse(pending.trim().slice(5).trim());
    if (!streamed) parse(whole);
    onEnd();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          end();
          controller.close();
          return;
        }
        take(decoder.decode(value, { stream: true }));
        controller.enqueue(value);
      } catch (error) {
        end();
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
      end();
    },
  });
}

/**
 * What a navigator call cost: what OpenRouter said it charged (`usage.cost`, in US$), else the catalog's price for its
 * tokens, else a price above every navigator model's.
 */
function navigatorCost(answeredBy: string, asked: string, usage: Record<string, unknown>): number {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) return usdToNanoUsd(usage.cost);
  const prompt = num(usage.prompt_tokens);
  const cached = num((usage.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens);
  const output = num(usage.completion_tokens);
  const tokens = {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: output,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
  const model = isKnownModel(answeredBy) ? answeredBy : isKnownModel(asked) ? asked : null;
  if (model) {
    try {
      return costNanoUsd(model, tokens);
    } catch {
      // Priced below.
    }
  }
  return prompt * UNPRICED_NAVIGATOR_NANO_PER_TOKEN.input + output * UNPRICED_NAVIGATOR_NANO_PER_TOKEN.output;
}
