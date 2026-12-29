import type * as AppApi from "@dougbot/ui/app-api";
/**
 * How much of what agents sent to their models came from the provider's prompt cache, for the usage screens
 * (Configurações › Uso, an agent's Uso, people's usage). Read from `usage_records` as it is: `input_tokens` already
 * leaves out the cache's reads and writes on every brain and provider (`capTokens` in `usage-caps.ts`), so the whole
 * prompt is the three summed and the hit rate is the share read from the cache.
 */

/** One group's prompt tokens: fresh input, read from the cache, written to it. */
export interface PromptTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

export type PromptCacheStats = AppApi.PromptCache;

const count = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

/** The rows' prompt tokens summed, with the share read from the cache. */
export function promptCacheOf(rows: Iterable<PromptTokens>): PromptCacheStats {
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  for (const r of rows) {
    input += count(r.input);
    cacheRead += count(r.cacheRead);
    cacheWrite += count(r.cacheWrite);
  }
  const total = input + cacheRead + cacheWrite;
  return {
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalPromptTokens: total,
    cacheHitRate: total > 0 ? cacheRead / total : null,
  };
}

/**
 * The rows grouped by `keyOf` (an agent, a model), each with its stats; groups with no prompt tokens left out, the
 * biggest prompt first.
 */
export function promptCacheBy<R extends PromptTokens>(
  rows: Iterable<R>,
  keyOf: (row: R) => string | null,
): { key: string; cache: PromptCacheStats }[] {
  const groups = new Map<string, PromptTokens>();
  for (const r of rows) {
    const key = keyOf(r);
    if (key === null) continue;
    const input = count(r.input);
    const cacheRead = count(r.cacheRead);
    const cacheWrite = count(r.cacheWrite);
    const acc = groups.get(key);
    if (acc) {
      acc.input += input;
      acc.cacheRead += cacheRead;
      acc.cacheWrite += cacheWrite;
    } else {
      groups.set(key, { input, cacheRead, cacheWrite });
    }
  }
  const out: { key: string; cache: PromptCacheStats }[] = [];
  for (const [key, acc] of groups) {
    const total = acc.input + acc.cacheRead + acc.cacheWrite;
    if (total <= 0) continue;
    out.push({
      key,
      cache: {
        inputTokens: acc.input,
        cacheReadTokens: acc.cacheRead,
        cacheWriteTokens: acc.cacheWrite,
        totalPromptTokens: total,
        cacheHitRate: acc.cacheRead / total,
      },
    });
  }
  return out.sort((a, b) => b.cache.totalPromptTokens - a.cache.totalPromptTokens || a.key.localeCompare(b.key));
}
