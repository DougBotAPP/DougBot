import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { type MigrationMeta, readMigrationFiles } from "drizzle-orm/migrator";
import type { Database } from "./client";

export interface AppliedMigration {
  hash: string;
  createdAt: number;
}

export interface KnownMigration {
  tag: string;
  hash: string;
  when: number;
}

export interface LoadedMigrations {
  known: KnownMigration[];
  files: MigrationMeta[];
}

/**
 * How the database's migrations differ from this build's: a journal out of order (`journal`), a database another
 * lineage migrated (`other_build`: agentes.chat, a fork, a branch), one a newer version of this build migrated
 * (`newer`), or a migration changed after it was applied (`changed`).
 */
export type MigrationMismatchKind = "journal" | "other_build" | "newer" | "changed";

export interface MigrationMismatch {
  kind: MigrationMismatchKind;
  message: string;
}

/** Why the database's migrations don't match this build. */
export class MigrationMismatchError extends Error {
  constructor(
    message: string,
    readonly kind: MigrationMismatchKind = "changed",
  ) {
    super(message);
    this.name = "MigrationMismatchError";
  }
}

/**
 * Compares the migrations recorded in the database with this build's files,
 * by position: a changed file (other hash or journal date) at an applied
 * index, or more applied migrations than files (an older build against a
 * newer database) is a mismatch. Committed migrations are frozen; a fix
 * always goes in a new migration.
 */
export function checkMigrations(applied: AppliedMigration[], known: KnownMigration[]): string | null {
  return migrationMismatch(applied, known)?.message ?? null;
}

/** `checkMigrations` with the kind of mismatch, which the desktop app acts on (an exit code of its own). */
export function migrationMismatch(applied: AppliedMigration[], known: KnownMigration[]): MigrationMismatch | null {
  // Drizzle runs only migrations dated after the newest applied one: one dated earlier is skipped without a word.
  for (let i = 1; i < known.length; i++) {
    const [before, k] = [known[i - 1] as KnownMigration, known[i] as KnownMigration];
    if (k.when <= before.when) {
      return {
        kind: "journal",
        message: `Migration ${k.tag} is dated before ${before.tag} in the journal, so a database that has ${before.tag} would skip it. Regenerate it after the latest migration.`,
      };
    }
  }
  if (applied.length > known.length) {
    // Same history up to here, then another one: a build of another lineage (agentes.chat, a fork, a
    // feature branch) migrated this database, so no newer release of this one will ever open it.
    const split = known.findIndex((k, i) => {
      const a = applied[i] as AppliedMigration;
      return a.hash !== k.hash || a.createdAt !== k.when;
    });
    if (split !== -1) {
      const shared = split === 0 ? "no migration" : `migrations up to ${(known[split - 1] as KnownMigration).tag}`;
      return {
        kind: "other_build",
        message: `The database has ${applied.length} migrations that share ${shared} with this build, then differ from ${(known[split] as KnownMigration).tag} on: it was migrated by another build (such as agentes.chat or a fork) using the same data folder, not by a newer version of this one. Run the build that migrated it, or move its data folder aside to start this one with a fresh database.`,
      };
    }
    return {
      kind: "newer",
      message: `The database has ${applied.length} migrations but this build knows ${known.length}: it was migrated by a newer version. Deploy that version (or newer) instead.`,
    };
  }
  for (let i = 0; i < applied.length; i++) {
    const a = applied[i] as AppliedMigration;
    const k = known[i] as KnownMigration;
    if (a.hash !== k.hash || a.createdAt !== k.when) {
      return {
        kind: "changed",
        message: `Migration ${k.tag} was changed after it was applied (the database has another version of it). Committed migrations are frozen: restore the file and put the change in a new migration.`,
      };
    }
  }
  return null;
}

/** Postgres SQLSTATE code from a driver error or Drizzle's wrapper (`cause` chain). */
export function pgErrorCode(error: unknown): string | undefined {
  let e: unknown = error;
  for (let depth = 0; depth < 10 && e && typeof e === "object"; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/** True when Postgres reports a missing relation (`42P01`) or schema (`3F000`). */
export function isUndefinedTable(error: unknown): boolean {
  const code = pgErrorCode(error);
  return code === "42P01" || code === "3F000";
}

/** Immutable migrations shipped with this build; cached once per process while custom folders always read fresh. */
const BUNDLED_MIGRATIONS_FOLDER = resolve(import.meta.dir, "../migrations");
let bundledMigrations: LoadedMigrations | undefined;

function readLoadedMigrations(folder: string): LoadedMigrations {
  const journal = JSON.parse(readFileSync(`${folder}/meta/_journal.json`, "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const files = readMigrationFiles({ migrationsFolder: folder });
  return {
    known: journal.entries.map((e, i) => ({ tag: e.tag, when: e.when, hash: files[i]?.hash ?? "" })),
    files,
  };
}

/** Reads the journal and SQL migration files once, returning both guard metadata and Drizzle's migration list. */
export function loadMigrations(migrationsFolder: string): LoadedMigrations {
  if (migrationsFolder === BUNDLED_MIGRATIONS_FOLDER) {
    if (!bundledMigrations) bundledMigrations = readLoadedMigrations(migrationsFolder);
    return bundledMigrations;
  }
  return readLoadedMigrations(migrationsFolder);
}

/** This build's migrations, with drizzle's own hashing (sha256 of the SQL file). */
export function knownMigrations(migrationsFolder: string): KnownMigration[] {
  return [...loadMigrations(migrationsFolder).known];
}

/** Migrations recorded in `drizzle.__drizzle_migrations` (none on a fresh database). */
export async function appliedMigrations(db: Database): Promise<AppliedMigration[]> {
  let result: unknown;
  try {
    result = await db.execute(sql`select hash, created_at from drizzle.__drizzle_migrations order by created_at, id`);
  } catch (error) {
    if (isUndefinedTable(error)) return [];
    throw error;
  }
  const list = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
    hash: string;
    created_at: string | number;
  }[];
  return list.map((r) => ({ hash: r.hash, createdAt: Number(r.created_at) }));
}

/** Boot guard: throws (before anything is migrated) when the database and this build disagree. */
export async function assertMigrationsMatch(
  db: Database,
  migrationsFolder: string,
  preloaded?: LoadedMigrations,
): Promise<AppliedMigration[]> {
  const applied = await appliedMigrations(db);
  const known = preloaded ? preloaded.known : loadMigrations(migrationsFolder).known;
  const problem = migrationMismatch(applied, known);
  if (problem) throw new MigrationMismatchError(problem.message, problem.kind);
  return applied;
}
