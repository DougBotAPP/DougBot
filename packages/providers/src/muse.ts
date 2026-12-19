import { PROVIDERS } from "./catalog";
import { createOpenAIProvider } from "./openai";
import type { ModelProvider } from "./types";

/**
 * Meta's Muse models over Meta's own Model API (docs/adr/doug-0213-muse-provider.md): the Responses API, which Meta
 * recommends, through OpenAI's adapter. What differs from OpenAI's is behind its `muse` option.
 */
export const createMuseProvider = (
  options: { baseURL?: string; maxRetries?: number; fetch?: typeof fetch } = {},
): ModelProvider => createOpenAIProvider({ baseURL: PROVIDERS.meta.baseURL, ...options, id: "meta", muse: true });
