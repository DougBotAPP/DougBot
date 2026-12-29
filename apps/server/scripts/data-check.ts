/**
 * Whether what this server has stored keeps the rules no constraint says (`packages/engine/src/data-invariants.ts`):
 * nothing crosses a workspace, what ended says when, nothing refused was carried out. Reads only; prints each broken
 * rule and how many rows break it, never a row, and exits 1 when any does.
 *
 *   bun run check:data
 *
 * In the server's container: `docker compose exec dougbot bun run check:data`.
 */
import { loadConfig } from "@dougbot/config";
import { createDatabase } from "@dougbot/db";
import { dataBreaches } from "../../../packages/engine/src/data-invariants";

const database = createDatabase({ url: loadConfig().DATABASE_URL, poolMax: 1 });
try {
  const { checked, breaches } = await dataBreaches(database.db);
  for (const { rule, rows } of breaches) console.log(`broken  ${rule}: ${rows} rows`);
  console.log(`${checked} rules checked, ${breaches.length} broken`);
  if (breaches.length > 0) process.exitCode = 1;
} finally {
  await database.close();
}
