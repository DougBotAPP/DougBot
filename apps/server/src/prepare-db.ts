import { type DatabaseHandle, ensureMessagePartitions, MigrationMismatchError } from "@dougbot/db";
import type { Logger } from "./logger";

/** How long error reports still on their way get before the process exits. */
const EXIT_FLUSH_MS = 2_000;

/**
 * The exit code of a database another build (agentes.chat, a fork) migrated: no version of this one will ever open it,
 * so the desktop app stops trying and asks what to do with it (`OTHER_BUILD` in its `local-server.ts`).
 */
export const EXIT_OTHER_BUILD = 6;

export interface PrepareDatabaseOptions {
  /**
   * Run Doug team house-material reference migration and skill sync after schema migrations.
   * Only meaningful once the server has loaded Doug team texts (during full boot); standalone CLI
   * commands (`main.ts migrate`) leave this off so they do not pull in `@dougbot/engine`.
   */
  syncHouseMaterial?: boolean;
}

/**
 * The database steps of boot, shared with `main.ts migrate`: pending
 * migrations (unless `migrate` is false), then the upcoming `messages`
 * partitions. Exits 1 when the database's migrations don't match this build,
 * `EXIT_OTHER_BUILD` when another build migrated it.
 */
export async function prepareDatabase(
  database: DatabaseHandle,
  log: Logger,
  migrate = true,
  options: PrepareDatabaseOptions = {},
) {
  if (migrate) {
    log.info("applying database migrations");
    try {
      await database.migrate();
    } catch (error) {
      if (error instanceof MigrationMismatchError) {
        // Never re-run or skip a changed migration against a real database.
        log.error("refusing to migrate: the database's migrations don't match this build", {
          reason: error.message,
          error,
        });
        await log.flush(EXIT_FLUSH_MS);
        process.exit(error.kind === "other_build" ? EXIT_OTHER_BUILD : 1);
      }
      throw error;
    }
  }
  await ensureMessagePartitions(database.db);
  if (options.syncHouseMaterial) {
    // The Doug team's material out of rows made before it was kept by reference (docs/adr/doug-0063-protected-house-material.md).
    const { protectHouseMaterial, syncHouseAgentSkills } = await import("@dougbot/engine");
    const protectedNow = await protectHouseMaterial(database.db);
    if (protectedNow.agents + protectedNow.skills > 0) log.info("house material kept by reference", protectedNow);
    const synced = await syncHouseAgentSkills(database.db);
    if (synced.created + synced.linked + synced.descriptions > 0) log.info("house agent skills synced", synced);
  }
}
