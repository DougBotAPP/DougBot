import { spyOn } from "bun:test";
import { type Database, rowsOf, tracingLogger } from "@dougbot/db";

type Query = (sql: string, params: unknown[]) => Promise<unknown>;

/** Replay a bound statement through the fixture driver. ANALYZE executes it a second time. */
export async function explainQuery(db: Database, match: string, run: () => Promise<unknown>) {
  const logged = spyOn(tracingLogger, "logQuery");
  try {
    await run();
    for (const call of logged.mock.calls) {
      const [text, params] = call as readonly unknown[];
      if (typeof text !== "string" || !text.includes(match) || !Array.isArray(params)) continue;
      const client = (db as unknown as { $client: { query?: Query; unsafe: Query } }).$client;
      const explain = `explain (analyze, costs off, timing off) ${text}`;
      const plan = client.query ? await client.query(explain, params) : await client.unsafe(explain, params);
      return rowsOf<{ "QUERY PLAN": string }>(plan).map((r) => r["QUERY PLAN"]);
    }
    throw new Error(`Missing query matching ${match}`);
  } finally {
    logged.mockRestore();
  }
}
