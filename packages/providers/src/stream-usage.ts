import { estimateTokens, type ModelRequest, type ModelUsage, type PartialUsage, promptChars } from "./types";

/** Before the first event, neither token count has been reported. */
export const initialUsage = (): PartialUsage => ({
  inputTokens: null,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: null,
  outputChars: 0,
});

export const estimatedUsage = (request: ModelRequest, outputChars: number): ModelUsage => ({
  inputTokens: estimateTokens(promptChars(request)),
  outputTokens: estimateTokens(outputChars),
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});
