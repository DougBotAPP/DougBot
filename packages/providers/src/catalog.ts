import { antigravityBaseModel } from "./plans";
import type { ModelUsage } from "./types";

/**
 * Prices in nano-USD per token (1e-9 USD), i.e. USD per million tokens × 1000,
 * so every cost is an exact integer. First-party Anthropic API list prices,
 * checked on Anthropic's pricing page (2026-10-20, Fable 5.1 2026-11-09); cache
 * reads are listed per model (Fable 5.1: $0.25/MTok, Opus 5.5: $0.20/MTok,
 * Sonnet 5.5: $0.10/MTok), cache writes use the 5-minute rate (1.25 × input);
 * 1-hour writes cost `LONG_CACHE_WRITE` × input.
 * Update this table when prices change: usage records store the computed cost,
 * so history is never repriced.
 */
export interface TokenPrices {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ProviderInfo {
  label: string;
  /** The API it speaks, which picks its adapter (`createModelProviders`). */
  protocol:
    | "anthropic"
    | "openai"
    | "gemini"
    | "openrouter"
    | "commandcode"
    | "opendesign"
    | "muse"
    | "custom"
    | "chat";
  /** Replaces the SDK's default host. */
  baseURL?: string;
  /**
   * Another company's Anthropic-compatible endpoint, sent only what it takes
   * (`createAnthropicProvider`). `toolChoiceAny`: it honors `tool_choice: any`
   * with thinking off, so structured output can force its tool.
   */
  compat?: { toolChoiceAny: boolean };
}

/**
 * Model providers DougBot can talk to. Adding one is an entry here,
 * catalog rows with its prices, and an adapter for its protocol; the database
 * stores the provider id as text, so no migration is needed.
 */
export const PROVIDERS = {
  anthropic: { label: "Claude", protocol: "anthropic" },
  openai: { label: "OpenAI", protocol: "openai" },
  gemini: { label: "Gemini", protocol: "gemini" },
  deepseek: {
    label: "DeepSeek",
    protocol: "anthropic",
    baseURL: "https://api.deepseek.com/anthropic",
    compat: { toolChoiceAny: true },
  },
  moonshot: {
    label: "Kimi",
    protocol: "anthropic",
    baseURL: "https://api.moonshot.ai/anthropic",
    compat: { toolChoiceAny: true },
  },
  // Z.ai documents only `tool_choice: auto`. MiniMax documents `any` too, untried here, so its tool isn't forced yet.
  zai: {
    label: "Z.ai",
    protocol: "anthropic",
    baseURL: "https://api.z.ai/api/anthropic",
    compat: { toolChoiceAny: false },
  },
  minimax: {
    label: "MiniMax",
    protocol: "anthropic",
    baseURL: "https://api.minimax.io/anthropic",
    compat: { toolChoiceAny: false },
  },
  // Meta's own Model API, named after its models: "Meta" is already the WhatsApp and Meta Ads connections' name.
  meta: { label: "Muse", protocol: "muse", baseURL: "https://api.meta.ai/v1" },
  // Its models come from its public list at run time (`openrouter.ts`), never from this catalog.
  openrouter: { label: "OpenRouter", protocol: "openrouter" },
  // Claude over Anthropic Messages, the rest over Chat Completions (`commandcode.ts`).
  commandcode: { label: "Command Code", protocol: "commandcode" },
  // GLM-5.3 Flash over Anthropic Messages, the rest over Chat Completions (`opendesign.ts`, ADR 0186).
  opendesign: { label: "OpenDesign", protocol: "opendesign" },
  // Inception's Mercury over plain Chat Completions: the navigator's first model on the server's key
  // (docs/adr/doug-0062-doug-server-browser.md, addendum 2026-12-09), never an agent's.
  inception: { label: "Inception", protocol: "chat", baseURL: "https://api.inceptionlabs.ai/v1" },
  // A workspace's own endpoint (ADR 0146): its address, API style and models live on its credential (`custom.ts`).
  custom: { label: "Other provider", protocol: "custom" },
} as const satisfies Record<string, ProviderInfo>;

export type ProviderId = keyof typeof PROVIDERS;
export const PROVIDER_IDS = Object.keys(PROVIDERS) as [ProviderId, ...ProviderId[]];

export const isKnownProvider = (id: string): id is ProviderId => Object.hasOwn(PROVIDERS, id);

export interface ModelInfo {
  provider: ProviderId;
  label: string;
  prices: TokenPrices;
  /** Lower prices the provider charges until a day (UTC, exclusive): `prices` apply from then on. */
  intro?: { until: string; prices: TokenPrices };
  /**
   * Lower prices outside the provider's peak hours (UTC, `[from, to)`, Monday to Friday; weekends are off-peak all
   * day): `prices` are the peak ones.
   */
  offPeak?: { prices: TokenPrices; peakHoursUtc: readonly (readonly [number, number])[] };
  /** Prices for the whole request when its prompt exceeds `aboveInputTokens`. */
  longContext?: { aboveInputTokens: number; prices: TokenPrices };
  /** Ask the API to retry a refused request on a fallback model (Anthropic `fallbacks: "default"`). */
  serverSideFallback: boolean;
  /** Takes a reasoning `effort` (OpenAI reasoning models). */
  reasoning?: boolean;
  /** The provider's small, cheap model (summaries, reflection). */
  cheap?: boolean;
  /**
   * The provider's pick for routing and the judge (`routerModelOf`): its fastest model with the least thinking,
   * at about US$ 0.0006 a call or less. Not always its `cheap` one: one that always thinks is slower for the same cost.
   */
  router?: boolean;
  /**
   * The least thinking the model allows, which `effort: "none"` asks for: `off` turns it off, `minimal` keeps
   * a little (it can't be turned off). Absent: `none` goes as `low`.
   */
  leastThinking?: "off" | "minimal";
  /** Suggested for new agents of that provider. */
  recommended?: boolean;
  /** Its size in the provider's line, for "Automático": each run picks a tier, mapped back to a model. */
  tier?: ModelTier;
  /** Context window in tokens (prompt + output); absent = `DEFAULT_CONTEXT_WINDOW`. */
  contextWindow?: number;
  /** The most output tokens one call may ask for; the gateway caps each call at it. */
  maxOutputTokens?: number;
  /** The reasoning efforts it takes, highest first: a request's effort goes as the nearest. Absent: any. */
  efforts?: readonly string[];
  /** It can't follow an `outputSchema`: never a pick for routing, the judge or summaries. */
  structuredOutput?: false;
  /**
   * `false`: the pickers offer it only to a workspace with its provider's key (OpenRouter's long list, Command Code's).
   * `true`: a long list's good pick, shown first, greyed without a key. Absent: a catalog model.
   */
  pick?: boolean;
  /** No prices known (a workspace's own endpoint, ADR 0146): its calls cost 0 and count tokens only. */
  unpriced?: true;
  /** The code this row needs (`MODEL_FEED_LEVEL`, `model-feed.ts`); absent: any server can run it. */
  needs?: number;
  /** A workspace endpoint's name (ADR 0146), which the pickers group its models under. */
  endpoint?: string;
}

/** The sizes "Automático" chooses between: a fast cheap model, the everyday one, the strongest. */
export type ModelTier = "small" | "medium" | "large";
export const MODEL_TIERS: readonly ModelTier[] = ["small", "medium", "large"];

/**
 * An agent's model setting that is no model: each run picks the tier and the
 * effort (`packages/engine/src/auto-model.ts`). Never sent to a provider.
 */
export const AUTO_MODEL = "auto";
export const isAutoModel = (model: string | null | undefined) => model === AUTO_MODEL;

/** Context window assumed for a model without one in the catalog: the smallest current one, so runs stay inside it. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

// DeepSeek's peak hours through Command Code, at full price; the other 17 hours of a weekday and all weekend cost half.
const DEEPSEEK_PEAK = [
  [1, 4],
  [6, 10],
] as const;

// The efforts OpenDesign Go lists for its models, highest first.
const OPENDESIGN_EFFORTS = ["max", "high", "low"] as const;

// Token rates in nano-USD, in TokenPrices order. A write normally costs the input rate.
function rates(input: number, output: number, cacheRead: number, cacheWrite = input): TokenPrices {
  return { input, output, cacheRead, cacheWrite };
}

type PartnerOptions = Pick<
  ModelInfo,
  "longContext" | "offPeak" | "tier" | "cheap" | "recommended" | "router" | "leastThinking" | "structuredOutput"
>;

// All current GPT-6 Standard rows double prompt rates and charge 1.5x for output above 272K.
function gpt6(
  label: string,
  prices: TokenPrices,
  flags: Pick<ModelInfo, "tier" | "cheap" | "recommended" | "router" | "leastThinking"> = {},
): ModelInfo {
  const { input, output, cacheRead, cacheWrite } = prices;
  return {
    provider: "openai",
    label,
    prices,
    longContext: { aboveInputTokens: 272_000, prices: rates(2 * input, 1.5 * output, 2 * cacheRead, 2 * cacheWrite) },
    contextWindow: 1_050_000,
    serverSideFallback: false,
    reasoning: true,
    ...flags,
  };
}

// Keep the field order of the published model feed.
function commandCode(
  label: string,
  prices: TokenPrices,
  contextWindow: number,
  { longContext, offPeak, ...flags }: PartnerOptions = {},
): ModelInfo {
  return {
    provider: "commandcode",
    pick: false,
    label,
    prices,
    ...(longContext && { longContext }),
    ...(offPeak && { offPeak }),
    contextWindow,
    serverSideFallback: false,
    ...flags,
  };
}

function openDesign(
  label: string,
  prices: TokenPrices,
  {
    longContext,
    contextWindow = 1_048_000,
    maxOutputTokens = 232_000,
    efforts = OPENDESIGN_EFFORTS,
    ...flags
  }: Omit<PartnerOptions, "offPeak"> & {
    contextWindow?: number;
    maxOutputTokens?: number;
    efforts?: readonly string[] | null;
  } = {},
): ModelInfo {
  return {
    provider: "opendesign",
    pick: false,
    label,
    prices,
    ...(longContext && { longContext }),
    contextWindow,
    maxOutputTokens,
    ...(efforts && { efforts }),
    serverSideFallback: false,
    ...flags,
  };
}

export const MODEL_CATALOG: Record<string, ModelInfo> = {
  // Claude Fable 5.2, Fable 5.1's successor at a lower price: $8 / $0.20 / $10 / $40 across its whole 1M-token
  // window (2026-11-17). Like 5.1, no tier and no pick for routing or system tasks: people choose it.
  "claude-fable-5-2": {
    provider: "anthropic",
    label: "Claude Fable 5.2",
    prices: { input: 8000, output: 40000, cacheRead: 200, cacheWrite: 10000 },
    contextWindow: 1_000_000,
    serverSideFallback: true,
  },
  // Its 1M-token window from platform.claude.com/docs/en/about-claude/models/overview, all of it at these prices
  // (2026-11-09). No tier and no pick for routing or system tasks: "Automático" never chooses it, people do.
  "claude-fable-5-1": {
    provider: "anthropic",
    label: "Claude Fable 5.1",
    prices: { input: 10000, output: 50000, cacheRead: 250, cacheWrite: 12500 },
    contextWindow: 1_000_000,
    serverSideFallback: true,
  },
  // Claude Opus 5.6 and Sonnet 5.6, at the 5.5 models' prices across the whole 1M-token window
  // (platform.claude.com/docs/en/about-claude/pricing, 2026-12-21). Opus 5.6 needs an account that keeps data for 30
  // days: one under zero data retention is refused and stays on 5.5.
  "claude-opus-5-6": {
    provider: "anthropic",
    label: "Claude Opus 5.6",
    prices: { input: 4000, output: 20000, cacheRead: 200, cacheWrite: 5000 },
    contextWindow: 1_000_000,
    serverSideFallback: true,
    tier: "large",
  },
  "claude-sonnet-5-6": {
    provider: "anthropic",
    label: "Claude Sonnet 5.6",
    prices: { input: 2000, output: 10000, cacheRead: 100, cacheWrite: 2500 },
    contextWindow: 1_000_000,
    serverSideFallback: true,
    recommended: true,
    tier: "medium",
  },
  // The previous generation, after the 5.6 models on purpose: a tier goes to its first model, so "Automático" picks 5.6
  // and these stand in for a key that lacks it. Agents set to them stay on them, and a request the 5.6 models refuse
  // may be answered, and priced, by one.
  "claude-opus-5-5": {
    provider: "anthropic",
    label: "Claude Opus 5.5",
    prices: { input: 4000, output: 20000, cacheRead: 200, cacheWrite: 5000 },
    contextWindow: 1_000_000,
    serverSideFallback: true,
    tier: "large",
  },
  "claude-sonnet-5-5": {
    provider: "anthropic",
    label: "Claude Sonnet 5.5",
    prices: { input: 2000, output: 10000, cacheRead: 100, cacheWrite: 2500 },
    contextWindow: 1_000_000,
    serverSideFallback: true,
    tier: "medium",
  },
  "claude-haiku-5-5": {
    provider: "anthropic",
    label: "Claude Haiku 5.5",
    prices: { input: 100, output: 500, cacheRead: 10, cacheWrite: 125 },
    longContext: { aboveInputTokens: 100_000, prices: { input: 500, output: 2500, cacheRead: 50, cacheWrite: 625 } },
    contextWindow: 1_000_000,
    serverSideFallback: false,
    cheap: true,
    router: true,
    leastThinking: "off",
    tier: "small",
  },
  // OpenAI, Standard tier, checked on developers.openai.com/api/docs/pricing (2026-10-20, GPT-6.1 Terra
  // 2026-10-31, GPT-6 Astra 2026-11-09); cache writes at the 30-minute rate. Above 272K prompt tokens, input,
  // cached input and cache writes cost 2×, output 1.5×. Context windows from each model's page (2026-10-26,
  // Terra's 2026-10-31, Astra's 2026-11-09).
  // GPT-6.2 Astra and Sol (2026-12): $8 / $0.40 / $40 and Sol at 6.1 Sol's rates, the same 1,050,000-token window and
  // 272K long-context rule; Codex lists both on ChatGPT (models_cache, codex-cli 0.172.0) and calls 6.1 Sol the
  // previous generation, so 6.2 Sol is OpenAI's recommended model and Automático's medium tier.
  // GPT-6.3 Astra (developers.openai.com/api/docs/models/gpt-6.3-astra, read 2026-12-11): OpenAI's flagship, at
  // 6.2 Astra's rates ($8 / $0.40 / $10 / $40, $16 / $0.80 / $20 / $60 above 272K), the same window, 128K output.
  // No tier and no pick for routing or system tasks, so "Automático" never chooses it, people do.
  "gpt-6.3-astra": gpt6("GPT-6.3 Astra", rates(8000, 40000, 400, 10000)),
  // The previous flagship: no tier, people pick it.
  "gpt-6.2-astra": gpt6("GPT-6.2 Astra", rates(8000, 40000, 400, 10000)),
  "gpt-6.2-sol": gpt6("GPT-6.2 Sol", rates(2000, 10000, 100, 2500), { recommended: true, tier: "medium" }),
  // OpenAI's previous flagship, 5× GPT-6.1 Sol's prices: no tier and no pick for routing or system tasks, so
  // "Automático" never chooses it, people do.
  "gpt-6-astra": gpt6("GPT-6 Astra", rates(10000, 50000, 1000, 12500)),
  "gpt-6.1-sol": gpt6("GPT-6.1 Sol", rates(2000, 10000, 100, 2500)),
  // No tier and no pick for routing or system tasks: "Automático" never chooses it, people do.
  "gpt-6.1-terra": gpt6("GPT-6.1 Terra", rates(1000, 5000, 50, 1250)),
  "gpt-6-sol": gpt6("GPT-6 Sol", rates(2000, 10000, 200, 2500)),
  "gpt-6-luna": gpt6("GPT-6 Luna", rates(100, 500, 10, 125), {
    cheap: true,
    router: true,
    leastThinking: "off",
    tier: "small",
  }),
  // Gemini (Interactions API), Standard tier, from ai.google.dev/gemini-api/docs/pricing (2026-10-27). Thinking is
  // billed as output. Caching is implicit, with no write charge, so a cache write costs the input rate (none is ever
  // reported). Argon and 3.8 Flash cost half until the day in `intro`. Gemini 4 Hydrogen (GA 2026-11-12, the Flash
  // tier of Gemini 4) is at 3.8 Flash's list price with no intro discount, and is the line's recommended model.
  // Gemini 4 Neon (2026-11-18): $3 / $15, $0.15 cached, one price across the whole window and no free tier; listed
  // after Argon so Automático's large tier stays on Argon.
  "gemini-4-argon": {
    provider: "gemini",
    label: "Gemini 4 Argon",
    prices: { input: 4000, output: 20000, cacheRead: 200, cacheWrite: 4000 },
    intro: { until: "2026-12-01", prices: { input: 2000, output: 10000, cacheRead: 100, cacheWrite: 2000 } },
    contextWindow: 1_048_576,
    serverSideFallback: false,
    tier: "large",
  },
  "gemini-4-neon": {
    provider: "gemini",
    label: "Gemini 4 Neon",
    prices: { input: 3000, output: 15000, cacheRead: 150, cacheWrite: 3000 },
    contextWindow: 1_048_576,
    serverSideFallback: false,
    tier: "large",
  },
  "gemini-4-hydrogen": {
    provider: "gemini",
    label: "Gemini 4 Hydrogen",
    prices: { input: 1500, output: 7500, cacheRead: 150, cacheWrite: 1500 },
    contextWindow: 1_048_576,
    serverSideFallback: false,
    recommended: true,
    tier: "medium",
  },
  "gemini-3.8-flash": {
    provider: "gemini",
    label: "Gemini 3.8 Flash",
    prices: { input: 1500, output: 7500, cacheRead: 150, cacheWrite: 1500 },
    intro: { until: "2027-01-01", prices: { input: 750, output: 3750, cacheRead: 75, cacheWrite: 750 } },
    contextWindow: 1_048_576,
    serverSideFallback: false,
    tier: "medium",
  },
  // It can't stop thinking: `minimal` is the least.
  "gemini-3.5-flash-lite": {
    provider: "gemini",
    label: "Gemini 3.5 Flash-Lite",
    prices: { input: 300, output: 2500, cacheRead: 30, cacheWrite: 300 },
    contextWindow: 1_048_576,
    serverSideFallback: false,
    cheap: true,
    router: true,
    leastThinking: "minimal",
    tier: "small",
  },
  // Anthropic-compatible providers, from each one's pricing page (2026-10-24). A cache write costs the
  // input rate. DeepSeek stores its peak rates (off-peak is half), so budgets err high. `deepseek-flash` is
  // served by DeepSeek-V4.1-Flash-1214 since 2026-12-14, at the same prices (api-docs.deepseek.com/updates).
  "deepseek-flash": {
    provider: "deepseek",
    label: "DeepSeek Flash",
    prices: { input: 300, output: 1200, cacheRead: 6, cacheWrite: 300 },
    contextWindow: 1_000_000,
    serverSideFallback: false,
    cheap: true,
    router: true,
    leastThinking: "off",
    recommended: true,
    tier: "small",
  },
  "deepseek-v4-pro": {
    provider: "deepseek",
    label: "DeepSeek V4 Pro",
    prices: { input: 1320, output: 3960, cacheRead: 44, cacheWrite: 1320 },
    contextWindow: 1_000_000,
    serverSideFallback: false,
    tier: "large",
  },
  // K3.1 Pro is Kimi's strongest and cheapest; K3 (previous flagship) stays choosable, never picked by "Automático".
  "kimi-k3.1-pro": {
    provider: "moonshot",
    label: "Kimi K3.1 Pro",
    prices: { input: 2000, output: 10000, cacheRead: 200, cacheWrite: 2000 },
    contextWindow: 1_048_576,
    serverSideFallback: false,
    recommended: true,
    tier: "medium",
  },
  "kimi-k3": {
    provider: "moonshot",
    label: "Kimi K3",
    prices: { input: 3000, output: 15000, cacheRead: 300, cacheWrite: 3000 },
    contextWindow: 1_048_576,
    serverSideFallback: false,
  },
  "glm-5.3": {
    provider: "zai",
    label: "GLM-5.3",
    prices: { input: 1400, output: 4400, cacheRead: 260, cacheWrite: 1400 },
    contextWindow: 1_000_000,
    serverSideFallback: false,
    recommended: true,
    tier: "medium",
  },
  // Always thinks (Z.ai: it "cannot be disabled"), still the line's fastest for routing.
  "glm-5.3-flash": {
    provider: "zai",
    label: "GLM-5.3 Flash",
    prices: { input: 150, output: 500, cacheRead: 30, cacheWrite: 150 },
    contextWindow: 1_000_000,
    serverSideFallback: false,
    cheap: true,
    router: true,
    tier: "small",
  },
  // Routes for MiniMax: thinking off by default, while M3.1 Flash always thinks (at `max` unless told) for the
  // same cost a call.
  "MiniMax-M3": {
    provider: "minimax",
    label: "MiniMax M3",
    prices: { input: 300, output: 1200, cacheRead: 60, cacheWrite: 300 },
    longContext: { aboveInputTokens: 512_000, prices: { input: 600, output: 2400, cacheRead: 120, cacheWrite: 600 } },
    contextWindow: 1_000_000,
    serverSideFallback: false,
    router: true,
    leastThinking: "off",
    recommended: true,
    tier: "medium",
  },
  "MiniMax-M3.1-Flash": {
    provider: "minimax",
    label: "MiniMax M3.1 Flash",
    prices: { input: 150, output: 600, cacheRead: 15, cacheWrite: 150 },
    contextWindow: 1_000_000,
    serverSideFallback: false,
    cheap: true,
    tier: "small",
  },
  // Command Code at its published rates (commandcode.ai/docs/resources/pricing-limits); its model list has no prices.
  // Claude's and GPT's rows keep their makers' long-context prices.
  "commandcode:claude-opus-5-5": commandCode("Claude Opus 5.5", rates(4000, 20000, 200, 5000), 1_000_000),
  "commandcode:claude-sonnet-5-5": commandCode("Claude Sonnet 5.5", rates(2000, 10000, 100, 2500), 1_000_000, {
    tier: "large",
  }),
  "commandcode:claude-haiku-5-5": commandCode("Claude Haiku 5.5", rates(100, 500, 10, 125), 1_000_000, {
    longContext: { aboveInputTokens: 100_000, prices: rates(500, 2500, 50, 625) },
    router: true,
    leastThinking: "off",
  }),
  "commandcode:gpt-6.1-sol": commandCode("GPT-6.1 Sol", rates(2000, 10000, 100, 2500), 1_050_000, {
    longContext: { aboveInputTokens: 272_000, prices: rates(4000, 15000, 200, 5000) },
  }),
  "commandcode:gpt-6-luna": commandCode("GPT-6 Luna", rates(100, 500, 10, 125), 1_050_000, {
    longContext: { aboveInputTokens: 272_000, prices: rates(200, 750, 20, 250) },
  }),
  "commandcode:zai-org/GLM-5.3": commandCode("GLM-5.3", rates(1400, 4400, 260), 1_000_000, {
    recommended: true,
    tier: "medium",
  }),
  "commandcode:moonshotai/Kimi-K3.1-Pro": commandCode("Kimi K3.1 Pro", rates(2000, 10000, 200), 1_048_576),
  "commandcode:deepseek/deepseek-v4-pro": commandCode("DeepSeek V4 Pro", rates(1320, 3960, 44), 1_000_000, {
    offPeak: { prices: rates(660, 1980, 22), peakHoursUtc: DEEPSEEK_PEAK },
  }),
  "commandcode:deepseek/deepseek-v4.1-flash": commandCode("DeepSeek V4.1 Flash", rates(300, 1200, 6), 1_000_000, {
    offPeak: { prices: rates(150, 600, 3), peakHoursUtc: DEEPSEEK_PEAK },
    cheap: true,
    tier: "small",
  }),
  "commandcode:google/gemini-3.8-flash": commandCode("Gemini 3.8 Flash", rates(1500, 7500, 150), 1_000_000),
  "commandcode:deepseek/deepseek-v4.1-flash-fast": commandCode(
    "DeepSeek V4.1 Flash Fast",
    rates(320, 1160, 32),
    1_000_000,
    { offPeak: { prices: rates(160, 580, 16), peakHoursUtc: DEEPSEEK_PEAK } },
  ),
  "commandcode:deepseek/deepseek-v4.1-flash-ultrafast": commandCode(
    "DeepSeek V4.1 Flash Ultrafast",
    rates(2400, 9600, 48),
    1_048_576,
  ),
  "commandcode:z-ai/glm-5.3-flash": commandCode("GLM-5.3 Flash", rates(150, 500, 30), 1_048_576),
  "commandcode:z-ai/glm-5.3-flashx": commandCode("GLM-5.3 FlashX", rates(370, 1250, 75), 1_000_000, {
    structuredOutput: false,
  }),
  "commandcode:moonshotai/Kimi-K2.7-Code": commandCode("Kimi K2.7 Code", rates(950, 4000, 190), 256_000),
  "commandcode:moonshotai/Kimi-K2.7-Code-Highspeed": commandCode(
    "Kimi K2.7 Code HighSpeed",
    rates(1900, 8000, 380),
    262_000,
  ),
  "commandcode:minimax/minimax-m3.1-flash": commandCode("MiniMax M3.1 Flash", rates(150, 600, 15), 1_000_000, {
    structuredOutput: false,
  }),
  "commandcode:xiaomi/mimo-v2.6-pro": commandCode("MiMo V2.6 Pro", rates(435, 870, 4), 1_048_576, {
    structuredOutput: false,
  }),
  "commandcode:xiaomi/mimo-v2.6-pro-ultraspeed": commandCode(
    "MiMo V2.6 Pro UltraSpeed",
    rates(4350, 8700, 36),
    1_048_576,
    { structuredOutput: false },
  ),
  "commandcode:xiaomi/mimo-v2.6-flash": commandCode("MiMo V2.6 Flash", rates(140, 280, 3), 1_048_576, {
    structuredOutput: false,
  }),
  // Meta's own prices (2026-12-19); `meta/muse-ember`, below, is Ember 1.0.
  "commandcode:meta/muse-ember-1.1": commandCode("Muse Ember 1.1", rates(70, 350, 2), 1_048_576),
  "commandcode:meta/muse-wonder-1.0": commandCode("Muse Wonder 1.0", rates(4000, 20000, 200), 1_048_576),
  "commandcode:meta/muse-spark-1.3": commandCode("Muse Spark 1.3", rates(1250, 4250, 150), 1_048_576),
  "commandcode:meta/muse-spark-1.3-contributor": commandCode(
    "Muse Spark 1.3 Contributor",
    rates(100, 200, 2),
    1_048_576,
  ),
  "commandcode:meta/muse-spark-open": commandCode("Muse Spark Open", rates(1250, 4250, 150), 1_048_576),
  "commandcode:meta/muse-ember": commandCode("Muse Ember", rates(100, 500, 4), 1_048_576),
  // Meta's Muse on Meta's Model API (docs/adr/doug-0213-muse-provider.md), from dev.meta.ai/docs/pricing-rate-limits
  // (2026-12-19): one price at any context length, caching automatic with no write charge. Output caps: Ember's from
  // its page, Spark's and Wonder's from models.dev. None can stop thinking.
  "muse-ember-1.1": {
    provider: "meta",
    label: "Muse Ember 1.1",
    prices: { input: 70, output: 350, cacheRead: 2, cacheWrite: 70 },
    contextWindow: 1_048_576,
    maxOutputTokens: 524_288,
    serverSideFallback: false,
    reasoning: true,
    cheap: true,
    router: true,
    leastThinking: "minimal",
    tier: "small",
  },
  "muse-spark-1.3": {
    provider: "meta",
    label: "Muse Spark 1.3",
    prices: { input: 1250, output: 4250, cacheRead: 150, cacheWrite: 1250 },
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    serverSideFallback: false,
    reasoning: true,
    leastThinking: "minimal",
    recommended: true,
    tier: "medium",
  },
  // Meta's most capable model, in preview.
  "muse-wonder-1.0": {
    provider: "meta",
    label: "Muse Wonder 1.0",
    prices: { input: 4000, output: 20000, cacheRead: 200, cacheWrite: 4000 },
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    serverSideFallback: false,
    reasoning: true,
    leastThinking: "minimal",
    tier: "large",
  },
  // OpenDesign Go (ADR 0186). A model that is a row above keeps that row's prices; the others are at the dollar prices
  // of go.open-design.ai/models (2026-11-15). Where it lists no cache write, the input's rate counts; a price below a
  // thousandth of a dollar per million tokens rounds up. Context windows, output caps and efforts are its own.
  // Claude Haiku 5.5's row, its long-context prices too.
  "opendesign:claude-haiku-5.5": openDesign("Claude Haiku 5.5", rates(100, 500, 10, 125), {
    contextWindow: 1_000_000,
    longContext: { aboveInputTokens: 100_000, prices: rates(500, 2500, 50, 625) },
    maxOutputTokens: 132_000,
  }),
  // Inception's list prices (2026-12-09, $0.20 in and $0.70 out per million; launch prices are half): errs high.
  // The navigator's alone: no picker offers it.
  "mercury-3": {
    provider: "inception",
    pick: false,
    label: "Mercury 3",
    prices: { input: 200, output: 700, cacheRead: 200, cacheWrite: 200 },
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    serverSideFallback: false,
    structuredOutput: false,
  },
  "opendesign:deepseek-v4-flash": openDesign("DeepSeek V4 Flash", rates(440, 1320, 14)),
  // DeepSeek V4 Pro's row.
  "opendesign:deepseek-v4-pro": openDesign("DeepSeek V4 Pro", rates(1320, 3960, 44), { tier: "large" }),
  // `deepseek-flash`'s row, which is V4.1 Flash. Chat Completions sends it no reasoning field, so its thinking can't
  // be turned off: `minimal` is the least.
  "opendesign:deepseek-v4.1-flash": openDesign("DeepSeek V4.1 Flash", rates(300, 1200, 6), {
    cheap: true,
    router: true,
    leastThinking: "minimal",
    recommended: true,
    tier: "small",
  }),
  // `deepseek-flash`'s row: the same V4.1 Flash, for batch work.
  "opendesign:deepseek-v4.1-flash-eco": openDesign("DeepSeek V4.1 Flash Eco", rates(300, 1200, 6)),
  // Z.ai's `glm-5.3-flash` row. The only model sent to Anthropic Messages (`opendesign.ts`).
  "opendesign:glm-5.3-flash": openDesign("GLM-5.3 Flash", rates(150, 500, 30)),
  "opendesign:glm-5.3-flashx": openDesign("GLM-5.3 FlashX", rates(370, 1250, 75), {
    contextWindow: 1_000_000,
    structuredOutput: false,
  }),
  // GPT-6 Luna's row, its long-context prices too. OpenDesign lists no efforts for it.
  "opendesign:gpt-6-luna": openDesign("GPT-6 Luna", rates(100, 500, 10, 125), {
    contextWindow: 1_050_000,
    efforts: null,
    longContext: { aboveInputTokens: 272_000, prices: rates(200, 750, 20, 250) },
    maxOutputTokens: 304_000,
  }),
  "opendesign:kimi-k2.7-code": openDesign("Kimi K2.7 Code", rates(950, 4000, 190), {
    contextWindow: 262_000,
    maxOutputTokens: 262_000,
  }),
  "opendesign:mimo-v2.6-flash": openDesign("MiMo V2.6 Flash", rates(140, 280, 3), { structuredOutput: false }),
  "opendesign:mimo-v2.6-pro": openDesign("MiMo V2.6 Pro", rates(435, 870, 4), {
    structuredOutput: false,
    tier: "medium",
  }),
  // MiniMax's `MiniMax-M3.1-Flash` row: OpenDesign's price page doesn't list it.
  "opendesign:minimax-m3.1-flash": openDesign("MiniMax M3.1 Flash", rates(150, 600, 15), { structuredOutput: false }),
};

/**
 * Claude Code's aliases (`--model fable|opus|sonnet|haiku`) and today's ids in the catalog. Beside it, so the model list
 * read while the server runs moves both (docs/adr/doug-0225-model-list-feed.md).
 */
export const CLAUDE_CODE_ALIASES: Record<"fable" | "opus" | "sonnet" | "haiku", string> = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-6",
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
};

/** Models a provider lists at run time (OpenRouter's, `openrouter.ts`), beside the fixed catalog. */
let runtimeRows: [string, ModelInfo][] = [];
interface ProviderChoices {
  cheap?: string;
  recommended?: string;
  router?: string;
  tiers: Record<ModelTier, string[]>;
}

const listed = new Map<string, ModelInfo>();
const choices = new Map<string, ProviderChoices>();

function indexChoice(id: string, m: ModelInfo) {
  if (!m.tier && !m.cheap && !m.recommended && !m.router) return;
  let group = choices.get(m.provider);
  if (!group) {
    group = { tiers: { small: [], medium: [], large: [] } };
    choices.set(m.provider, group);
  }
  if (m.tier) group.tiers[m.tier].push(id);
  if (m.structuredOutput === false) return;
  if (m.cheap) group.cheap ??= id;
  if (m.recommended) group.recommended ??= id;
  if (m.router) group.router ??= id;
}

// Rebuild once after either list changes. Workspace endpoints are never global picks.
function refreshListed() {
  choices.clear();
  listed.clear();
  for (const [id, m] of Object.entries(MODEL_CATALOG)) indexChoice(id, m);
  for (const [id, m] of runtimeRows) {
    if (Object.hasOwn(MODEL_CATALOG, id)) continue;
    listed.set(id, m);
    indexChoice(id, m);
  }
}
refreshListed();

/** Replaces the models listed at run time. A catalog id is never shadowed. */
export function setListedModels(models: Record<string, ModelInfo>) {
  runtimeRows = Object.entries(models);
  refreshListed();
}

/**
 * A workspace's own endpoint's models (ADR 0146), by organization, under ids `custom:<credentialId>:<model>`: the
 * credential in the id keeps two workspaces' models (and the catalog's ids) apart. Never in `listedModels`.
 */
const custom = new Map<string, Map<string, ModelInfo>>();
/**
 * Every endpoint model this process has loaded, kept after it is removed or its key revoked: a call already running
 * still settles its cost by it. Only `modelInfo` reads it; who may call a model is `customModelOf`.
 */
const lastKnown = new Map<string, ModelInfo>();
const CUSTOM_ID = /^custom:([0-9a-f-]{36}):(.+)$/;

export const customModelId = (credentialId: string, model: string) => `custom:${credentialId}:${model}`;

/** The credential and the endpoint's own model id of a `custom:` id; null for any other id. */
export function parseCustomModel(id: string): { credentialId: string; model: string } | null {
  const m = CUSTOM_ID.exec(id);
  return m?.[1] && m[2] ? { credentialId: m[1], model: m[2] } : null;
}

export const isCustomModel = (id: string) => CUSTOM_ID.test(id);

/** Agents work by tool calls: a model that made one first, then an untested one, then one that only talked, then failed. */
const CHECK_RANK = { ok: 0, unchecked: 1, no_tools: 2, failed: 3 } as const;

/**
 * Every model of an endpoint failed its last test: nothing picks it on its own (Automático, a connect flow) while the
 * workspace has another way. A person may still pin one of its models: a gateway may only refuse the test.
 */
export const endpointFailed = (models: readonly { check?: "ok" | "no_tools" | "failed" | null }[] | undefined) =>
  Boolean(models?.length) && (models ?? []).every((m) => m.check === "failed");

/**
 * The one endpoint model an agent runs when nothing names one (Automático on an endpoint key, or a key just connected),
 * as its `custom:` id: the best last test (`CHECK_RANK`), the admin's order among equals. Null when it offers none.
 */
export function endpointModelId(
  credentialId: string,
  models: readonly { id: string; check?: "ok" | "no_tools" | "failed" | null }[],
): string | null {
  let best: (typeof models)[number] | undefined;
  for (const m of models) {
    if (!best || CHECK_RANK[m.check ?? "unchecked"] < CHECK_RANK[best.check ?? "unchecked"]) best = m;
  }
  return best ? customModelId(credentialId, best.id) : null;
}

/** Replaces an organization's endpoint models (full ids); an empty record forgets them. */
export function setCustomModels(orgId: string, models: Record<string, ModelInfo>) {
  prepareCustomModels(orgId, Object.entries(models))();
}

/** Build the snapshot once. A cache hit can reinstall it after a transaction loaded another list. */
export function prepareCustomModels(orgId: string, entries: Iterable<readonly [string, ModelInfo]>) {
  const snapshot = new Map(entries);
  return () => {
    if (custom.get(orgId) === snapshot) return;
    if (!snapshot.size) {
      custom.delete(orgId);
      return;
    }
    for (const [id, info] of snapshot) lastKnown.set(id, info);
    custom.set(orgId, snapshot);
  };
}

/** An organization's endpoint models, in the order they were set. */
export const customModelsOf = (orgId: string): [string, ModelInfo][] => [...(custom.get(orgId) ?? [])];

/** One endpoint model of this organization; undefined for another workspace's. */
export const customModelOf = (orgId: string, id: string) => custom.get(orgId)?.get(id);

/**
 * A model of the catalog, of a list read at run time or of an endpoint loaded in this process (also one removed
 * since, for the cost of a call still running); undefined for any other id.
 */
export function modelInfo(model: string): ModelInfo | undefined {
  if (Object.hasOwn(MODEL_CATALOG, model)) return MODEL_CATALOG[model];
  return isCustomModel(model) ? lastKnown.get(model) : listed.get(model);
}

/** An OpenRouter model id (`z-ai/glm-5.3`, `~z-ai/glm-latest`): the catalog's ids have a slash only on Command Code's. */
export const isOpenRouterModel = (model: string) =>
  model.includes("/") && !isCustomModel(model) && !model.startsWith("commandcode:");

/**
 * A model's provider: a workspace endpoint's by its id, the catalog's or the list's, else OpenRouter's by the id's
 * shape (its list not read yet).
 */
export const modelProvider = (model: string) =>
  isCustomModel(model)
    ? "custom"
    : (modelInfo(model)?.provider ?? (isOpenRouterModel(model) ? "openrouter" : undefined));

/** Persisted identity of a retry slot, shared by the picker and the executor. */
export function fallbackSlotKey(slot: {
  kind: string;
  provider?: string | null;
  credentialId?: string | null;
  machineId?: string | null;
  machineAccountId?: string | null;
  model?: string | null;
}) {
  const model = slot.model || AUTO_MODEL;
  if (slot.kind !== "api")
    return `plan:${slot.kind}:${slot.machineId ?? "none"}:${slot.machineAccountId ?? "default"}:${model}`;
  const provider = slot.provider ?? (isAutoModel(model) ? undefined : modelProvider(model)) ?? "unknown";
  return `api:${provider}:${slot.credentialId ?? "default"}:${model}`;
}

/** The primary's automatic API provider is selected at run time. */
export function primarySlotKey(agent: {
  brain?: string | null;
  model?: string | null;
  credentialId?: string | null;
  machineId?: string | null;
  brainAccountId?: string | null;
  brainModel?: string | null;
}) {
  const kind = agent.brain ?? "model";
  if (kind !== "model")
    return fallbackSlotKey({
      kind,
      machineId: agent.machineId ?? null,
      machineAccountId: agent.brainAccountId ?? null,
      model: agent.brainModel ?? null,
    });
  const model = agent.model || AUTO_MODEL;
  return fallbackSlotKey({
    kind: "api",
    model,
    credentialId: agent.credentialId ?? null,
    provider: isAutoModel(model) ? AUTO_MODEL : null,
  });
}

/** Every model: the catalog's, then the listed ones in their list's order. */
export function listedModels(): [string, ModelInfo][] {
  const rows = Object.entries(MODEL_CATALOG);
  for (const entry of listed) rows.push(entry);
  return rows;
}

/** What may stand before a model's id in a provider's words ("models/gemini-…", "zai-org/GLM-…"). */
const MODEL_PATH = "(?:(?:models|google|anthropic|openai|deepseek|zai-org|z-ai|moonshotai|minimax|xiaomi|meta)/)*";
/**
 * An id of the big makers' families, known to the catalog or not: it carries a number or a model's word, so a page's
 * address ("gemini-api") and a program ("claude-code") are no model.
 */
const MODEL_FAMILY =
  "(?:claude|gpt|gemini|deepseek)-(?=[a-z0-9.-]*?(?:\\d|\\b(?:opus|sonnet|haiku|fable|pro|flash|lite|chat|reasoner|coder)\\b))[a-z0-9]+(?:[.-][a-z0-9]+)*";

let modelNames: RegExp | undefined;
/** The catalog changed: its names are read again. */
export const forgetModelNames = () => {
  modelNames = undefined;
  refreshListed();
};
const modelNamePattern = () => {
  const known = Object.entries(MODEL_CATALOG).flatMap(([id, model]) => {
    const bare = id.slice(id.indexOf(":") + 1);
    return [id, bare, bare.slice(bare.lastIndexOf("/") + 1), model.label];
  });
  // The longest first: "Kimi K3.1 Pro" before "Kimi K3".
  const names = [...new Set(known)]
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(
    `(?<![\\w-])${MODEL_PATH}(?:${names.join("|")}|${MODEL_FAMILY})(?:\\[[a-z0-9]+\\])?(?![\\w-])`,
    "gi",
  );
};

/**
 * A provider's words with no model named in them (docs/adr/doug-0122): the catalog's ids and names, and any id of the
 * big makers' families, each read as "…". The rest stays as said.
 */
export function withoutModelNames(text: string): string {
  modelNames ??= modelNamePattern();
  return text.replace(modelNames, "…");
}

/**
 * The model a provider's system tasks use (summaries, reflection): its cheap
 * one, else its recommended one (a line with no small model, like Kimi's).
 */
export function cheapModelOf(provider: string): string | null {
  const own = choices.get(provider);
  return own?.cheap ?? own?.recommended ?? null;
}

/** The provider's model for routing and the judge, never a large one: null for a line with none (Kimi). */
export function routerModelOf(provider: string): string | null {
  return choices.get(provider)?.router ?? null;
}

const tierOrder: Record<ModelTier, readonly ModelTier[]> = {
  small: MODEL_TIERS,
  medium: ["medium", "small", "large"],
  large: ["large", "medium", "small"],
};

/**
 * Of one provider's models, the one for a tier: that tier, else the nearest
 * smaller one (a line without a large model answers with its medium one), else
 * the nearest larger. The apps label Automático's defaults with it too.
 */
export function nearestTier<T>(
  models: readonly T[],
  tier: ModelTier,
  tierOf: (model: T) => ModelTier | undefined,
): T | undefined {
  for (const t of tierOrder[tier]) {
    const hit = models.find((m) => tierOf(m) === t);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** A provider's model for a tier (`nearestTier`); null when the provider has no tiered model. */
export function modelForTier(provider: string, tier: ModelTier): string | null {
  const own = choices.get(provider);
  if (!own) return null;
  for (const t of tierOrder[tier]) {
    const id = own.tiers[t][0];
    if (id !== undefined) return id;
  }
  return null;
}

/**
 * The other models of `model`'s provider, in the order to try them when it has no quota or isn't offered to the key:
 * its own tier first, then the cheaper ones (likelier to be on a free tier), then the larger ones. Empty for a model
 * with no tier (a workspace's endpoint, most of OpenRouter's list).
 */
export function siblingModels(model: string): string[] {
  const own = modelInfo(model);
  if (!own?.tier) return [];
  const group = choices.get(own.provider);
  const siblings: string[] = [];
  if (!group) return siblings;
  for (const tier of tierOrder[own.tier]) {
    for (const id of group.tiers[tier]) if (id !== model) siblings.push(id);
  }
  return siblings;
}

/** The model's context window in tokens (`DEFAULT_CONTEXT_WINDOW` when the catalog doesn't say). */
export const contextWindowOf = (model: string) => modelInfo(model)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;

export const isKnownModel = (model: string) => modelInfo(model) !== undefined;

/**
 * `name` without a closing `[…]` (`claude-opus-5-5[1m]` → `claude-opus-5-5`), as `/\[[^\]]*\]$/` would cut it: from
 * the first `[` after the last `]` before the final one. By index, since the name may come from a computer and that
 * pattern backtracks on a long run of `[`.
 */
function withoutBracketSuffix(name: string): string {
  if (!name.endsWith("]")) return name;
  const end = name.length - 1;
  const lastClose = end > 0 ? name.lastIndexOf("]", end - 1) : -1;
  const open = name.indexOf("[", lastClose + 1);
  return open >= 0 && open < end ? name.slice(0, open) : name;
}

/** The catalog id of a model a CLI named (`claude-opus-5-5[1m]`, a dated `…-20261001`); null when it has no price. */
export function catalogModelOf(model: string | null | undefined): string | null {
  const base = model ? withoutBracketSuffix(model).replace(/-\d{8}$/, "") : model;
  return base && isKnownModel(base) ? base : null;
}

/**
 * The catalog id whose list prices a plan's tokens are read at: `catalogModelOf`, else the same name without the
 * thinking level the Antigravity CLI writes in it (`gemini-4-neon-high`), which the maker charges the same.
 */
export function listPriceModelOf(model: string | null | undefined): string | null {
  return catalogModelOf(model) ?? (model ? catalogModelOf(antigravityBaseModel(model)) : null);
}

/** A model's prices, or a throw: we never make a call we can't price. */
function infoOf(model: string): ModelInfo {
  const info = modelInfo(model);
  if (!info) throw new Error(`unknown model ${model}`);
  return info;
}

/** What a 1-hour cache write costs, in times the input price (Anthropic's extended TTL; only Claude is asked for one). */
export const LONG_CACHE_WRITE = 2;

const tokensCost = (p: TokenPrices, u: ModelUsage) =>
  u.inputTokens * p.input +
  u.outputTokens * p.output +
  u.cacheReadTokens * p.cacheRead +
  u.cacheWriteTokens * p.cacheWrite +
  (u.cacheWriteLongTokens ?? 0) * (LONG_CACHE_WRITE * p.input - p.cacheWrite);

/**
 * What a call made at `at` pays per token: the introductory prices before their day, the off-peak ones outside
 * the peak hours. Budget reservations
 * (`maxCostNanoUsd`, `outputTokensWithin`) keep the list prices on purpose, so they err high while a lower price
 * lasts; give them `at` too if that ever stops agents early.
 */
export const pricesAt = (info: ModelInfo, at = new Date()) => {
  if (info.intro && at.getTime() < Date.parse(info.intro.until)) return info.intro.prices;
  return info.offPeak && !atPeak(info.offPeak.peakHoursUtc, at) ? info.offPeak.prices : info.prices;
};

const atPeak = (hours: readonly (readonly [number, number])[], at: Date) => {
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  return day !== 0 && day !== 6 && hours.some(([from, to]) => hour >= from && hour < to);
};

/**
 * Cost in nano-USD of one call made at `at`. Throws for models outside the catalog (we never make a call we
 * can't price).
 */
export function costNanoUsd(model: string, usage: ModelUsage, at = new Date()): number {
  const info = infoOf(model);
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return tokensCost(
    info.longContext && prompt > info.longContext.aboveInputTokens ? info.longContext.prices : pricesAt(info, at),
    usage,
  );
}

/**
 * Many calls' tokens added up, at the base prices: a sum's prompt says nothing about any one call's, so it
 * never crosses a long-context threshold. Throws for models outside the catalog.
 */
export function summedCostNanoUsd(model: string, usage: ModelUsage): number {
  return tokensCost(infoOf(model).prices, usage);
}

export const higherPrices = (a: TokenPrices, b: TokenPrices): TokenPrices => ({
  input: Math.max(a.input, b.input),
  output: Math.max(a.output, b.output),
  cacheRead: Math.max(a.cacheRead, b.cacheRead),
  cacheWrite: Math.max(a.cacheWrite, b.cacheWrite),
});

// Cover every prompt category and price schedule possible up to this token count.
// An endpoint may charge more for reading cache than for fresh input.
function reservation(model: string, promptTokens: number, longCache: boolean) {
  const info = infoOf(model);
  let prices = info.prices;
  if (info.intro) prices = higherPrices(prices, info.intro.prices);
  if (info.offPeak) prices = higherPrices(prices, info.offPeak.prices);
  if (info.longContext && promptTokens > info.longContext.aboveInputTokens)
    prices = higherPrices(prices, info.longContext.prices);
  const write = longCache ? Math.max(prices.cacheWrite, LONG_CACHE_WRITE * prices.input) : prices.cacheWrite;
  return { prompt: promptTokens * Math.max(prices.input, prices.cacheRead, write), output: prices.output };
}

/** Upper bound of a call's cost for budget reservations. */
export function maxCostNanoUsd(
  model: string,
  promptTokens: number,
  maxOutputTokens: number,
  longCache = false,
): number {
  const { prompt, output } = reservation(model, promptTokens, longCache);
  return prompt + maxOutputTokens * output;
}

/** Output tokens that fit in `nanoUsd` after paying for the prompt (worst case), or 0. */
export function outputTokensWithin(model: string, promptTokens: number, nanoUsd: number, longCache = false): number {
  const { prompt, output } = reservation(model, promptTokens, longCache);
  const left = nanoUsd - prompt;
  if (nanoUsd <= 0 || left < 0) return 0;
  return output === 0 ? Infinity : Math.floor(left / output);
}

export const nanoUsdToUsd = (nano: number) => nano / 1e9;
export const usdToNanoUsd = (usd: number) => Math.round(usd * 1e9);
