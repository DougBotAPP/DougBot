import { modelInfo } from "@dougbot/providers/catalog";

/** `PROMPT_CACHE_TTL`: how long Claude's API keeps an API agent's prompt (docs/adr/0050-stable-prompt-prefix.md). */
export type PromptCacheTtlSetting = "auto" | "1h" | "5m";

/**
 * What `ModelRequest.cacheTtl` asks for a run; undefined is the provider's 5 minutes. An hour's write costs 2× the input
 * and 5 minutes' 1.25×, so the hour pays only where the next read may come after a pause: a person answering in a
 * conversation. A background run (a routine's) goes from call to call within minutes, each read renewing the 5, and the
 * next one is usually hours away.
 */
export function promptCacheTtl(setting: PromptCacheTtlSetting | undefined, background: boolean): "1h" | undefined {
  if (setting === "1h") return "1h";
  if (setting === "5m") return undefined;
  return background ? undefined : "1h";
}

const MINUTE = 60_000;
const OPENROUTER_CLAUDE = /^~?anthropic\//;
const OPENROUTER_GPT = /^~?openai\/gpt-(\d+)(?:\.(\d+))?/;

function isOpenRouterGptBreakpoint(model: string): boolean {
  const version = OPENROUTER_GPT.exec(model);
  if (!version) return false;
  const major = Number(version[1]);
  return major > 5 || (major === 5 && Number(version[2] ?? 0) >= 6);
}

/**
 * How long after a call a model's cache still holds the conversation: Claude's as asked (`cacheTtl`, direct or via
 * OpenRouter), OpenAI's the 30 minutes it promises since GPT-5.6 (direct or via OpenRouter); another provider's is
 * counted as 5 minutes.
 */
export function cacheLifeMs(model: string | undefined, cacheTtl: "1h" | undefined): number {
  if (!model) return 5 * MINUTE;
  const provider = modelInfo(model)?.provider;
  if (provider === "anthropic" || OPENROUTER_CLAUDE.test(model)) return cacheTtl === "1h" ? 60 * MINUTE : 5 * MINUTE;
  if (provider === "openai" || isOpenRouterGptBreakpoint(model)) return 30 * MINUTE;
  return 5 * MINUTE;
}
