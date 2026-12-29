import { schema, sql } from "@dougbot/db";

const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = schema.usageRecords;

// Each counter fits int4 independently. Widen before the first addition, even inside sum().
export const promptTokens = sql`${inputTokens}::bigint + ${cacheReadTokens} + ${cacheWriteTokens}`;
export const totalTokens = sql`${promptTokens} + ${outputTokens}`;
