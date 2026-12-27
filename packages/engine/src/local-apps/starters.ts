import { and, type Database, eq, inArray, schema } from "@dougbot/db";
import { caches } from "../cache";

const { localApps, localAppVersions, localAppRemovedStarters } = schema;

/**
 * Built-in starter sample Mini-Apps seeded once per workspace and remembered permanently if removed.
 * Adapted from OpenMausBot (`server/local-apps/starters.ts`, Copyright 2026 Milind Soni and OpenMausBot contributors,
 * Apache-2.0).
 */

export interface StarterAppDef {
  id: string;
  name: string;
  description: string;
  /** Lazily loads the starter HTML document on demand so steady-state reads never parse the bundled templates. */
  loadHtml: () => Promise<string>;
}

const htmlLoader = (load: () => Promise<{ default: unknown }>) => {
  let pending: Promise<string> | null = null;
  return () => {
    if (!pending) {
      pending = load()
        .then((mod) => String(mod.default))
        .catch((err) => {
          pending = null;
          throw err;
        });
    }
    return pending;
  };
};

export const STARTER_APPS: readonly StarterAppDef[] = [
  {
    id: "la_starter_ledger__",
    name: "Ledger",
    description: "Interactive financial ledger with filters and balance views",
    loadHtml: htmlLoader(() => import("./starters/ledger.html", { with: { type: "text" } })),
  },
  {
    id: "la_starter_cohorts_",
    name: "Cohort Studio",
    description: "Interactive retention cohorts and funnel analysis",
    loadHtml: htmlLoader(() => import("./starters/cohorts.html", { with: { type: "text" } })),
  },
  {
    id: "la_starter_fleet___",
    name: "Fleet Telemetry",
    description: "Live fleet metrics and status dashboard",
    loadHtml: htmlLoader(() => import("./starters/fleet.html", { with: { type: "text" } })),
  },
  {
    id: "la_starter_bigtable",
    name: "BigTable",
    description: "High-density filterable and sortable data grid",
    loadHtml: htmlLoader(() => import("./starters/bigtable.html", { with: { type: "text" } })),
  },
];

const STARTER_IDS = new Set(STARTER_APPS.map((s) => s.id));
const STARTER_ID_LIST = STARTER_APPS.map((s) => s.id);

export const isStarterAppId = (id: string) => STARTER_IDS.has(id);

const MAX_SEEDED_ORGS = 4096;
/**
 * Per-database set of workspaces known to have all non-removed starters seeded.
 * Paired with `caches.orgResources` (`${orgId}:startersSeeded`) so `invalidateOrg` (workspace reset),
 * `clearCaches()`, and cross-replica cache invalidations evict entries automatically while keeping isolated
 * database instances in tests strictly separated.
 */
const seededByDb = new WeakMap<Database, Set<string>>();
let invalidationGen = 0;

const starterCacheKey = (orgId: string) => `${orgId}:startersSeeded`;

function isSeeded(db: Database, orgId: string): boolean {
  const set = seededByDb.get(db);
  if (!set?.has(orgId)) return false;
  if (caches.orgResources.get(starterCacheKey(orgId)) === true) return true;
  set.delete(orgId);
  return false;
}

function markSeeded(db: Database, orgId: string): void {
  let set = seededByDb.get(db);
  if (!set) {
    set = new Set();
    seededByDb.set(db, set);
  }
  if (!set.has(orgId) && set.size >= MAX_SEEDED_ORGS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(orgId);
  caches.orgResources.set(starterCacheKey(orgId), true);
}

/** Forgets that `orgId` was already seeded with starter Mini-Apps (called before restoring a starter). */
export function invalidateStarterAppsCache(db: Database, orgId: string): void {
  invalidationGen += 1;
  seededByDb.get(db)?.delete(orgId);
  caches.orgResources.delete(starterCacheKey(orgId));
}

/**
 * Ensures any starter apps not previously removed by `orgId` exist in the workspace.
 * Safe under concurrent requests (uses `onConflictDoNothing`).
 */
export async function ensureStarterApps(db: Database, orgId: string): Promise<void> {
  if (isSeeded(db, orgId)) return;
  const gen = invalidationGen;

  const [removedRows, existingRows] = await Promise.all([
    db
      .select({ starterId: localAppRemovedStarters.starterId })
      .from(localAppRemovedStarters)
      .where(
        and(eq(localAppRemovedStarters.orgId, orgId), inArray(localAppRemovedStarters.starterId, STARTER_ID_LIST)),
      ),
    db
      .select({ id: localApps.id })
      .from(localApps)
      .where(and(eq(localApps.orgId, orgId), inArray(localApps.id, STARTER_ID_LIST))),
  ]);

  const removed = new Set(removedRows.map((r) => r.starterId));
  const existing = new Set(existingRows.map((r) => r.id));
  const missing = STARTER_APPS.filter((s) => !removed.has(s.id) && !existing.has(s.id));
  if (missing.length === 0) {
    if (gen === invalidationGen) markSeeded(db, orgId);
    return;
  }

  const htmlById = new Map(await Promise.all(missing.map(async (s) => [s.id, await s.loadHtml()] as const)));

  await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(localApps)
      .values(
        missing.map((starter) => ({
          orgId,
          id: starter.id,
          name: starter.name,
          sample: true,
          manifest: { description: starter.description, uses: [] },
        })),
      )
      .onConflictDoNothing({ target: [localApps.orgId, localApps.id] })
      .returning({ id: localApps.id });

    if (inserted.length === 0) return;

    const insertedIds = new Set(inserted.map((r) => r.id));
    const toVersion = missing.filter((s) => insertedIds.has(s.id));
    await tx
      .insert(localAppVersions)
      .values(
        toVersion.map((starter) => ({
          orgId,
          appId: starter.id,
          rev: 1,
          html: htmlById.get(starter.id) ?? "",
          sourceVersion: null,
          uses: [],
        })),
      )
      .onConflictDoNothing({ target: [localAppVersions.orgId, localAppVersions.appId, localAppVersions.rev] });
  });

  if (gen === invalidationGen) markSeeded(db, orgId);
}
