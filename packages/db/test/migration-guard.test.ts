import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrationsFolder } from "../src/client";
import {
  appliedMigrations,
  assertMigrationsMatch,
  checkMigrations,
  knownMigrations,
  MigrationMismatchError,
  migrationMismatch,
} from "../src/migration-guard";
import { createTestDatabase } from "./pglite";

const known = [
  { tag: "0000_init", hash: "a", when: 1 },
  { tag: "0001_more", hash: "b", when: 2 },
];

test("the SQL history and Drizzle's diff base survive pruning superseded schema snapshots", () => {
  const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  // The journal has gaps and hand-written migrations. The last generated snapshot is 0280, not 0282.
  expect(digest(JSON.stringify(knownMigrations(migrationsFolder).slice(0, 279)))).toBe(
    "cbf7561f3442b1530c98cbf58811a62950d6440b4fd85054321609ec4a20cabe",
  );
  expect(digest(readFileSync(join(migrationsFolder, "meta/0280_snapshot.json")))).toBe(
    "b8f66c0c184c437c8a21b499ee26e4e9dba9c910218f884ae39e345c5ebfa16f",
  );
});

test("be9effeec7, 54ede7b80b: every prefix can upgrade, and a divergent build stays distinct from a newer one at every split", () => {
  const files = knownMigrations(migrationsFolder);
  const applied = files.map(({ when, hash }) => ({ createdAt: when, hash }));
  for (let i = 0; i <= files.length; i++) {
    expect(migrationMismatch(applied.slice(0, i), files)).toBeNull();
    if (i < files.length) expect(migrationMismatch(applied, files.slice(0, i))?.kind).toBe("newer");
    if (i + 1 >= files.length) continue;
    const divergent = [...applied.slice(0, i), ...applied.slice(i + 1)];
    expect(migrationMismatch(divergent, files)?.kind).toBe("changed");
    if (i + 1 < divergent.length) expect(migrationMismatch(divergent, files.slice(0, i + 1))?.kind).toBe("other_build");
  }
});

test("matching, pending, changed and newer-database cases", () => {
  expect(checkMigrations([{ hash: "a", createdAt: 1 }], known)).toBeNull(); // one pending: fine
  expect(checkMigrations([], known)).toBeNull();
  expect(checkMigrations([{ hash: "x", createdAt: 1 }], known)).toContain("Migration 0000_init was changed");
  expect(checkMigrations([{ hash: "a", createdAt: 9 }], known)).toContain("0000_init"); // journal date changed
  expect(
    checkMigrations(
      [
        { hash: "a", createdAt: 1 },
        { hash: "b", createdAt: 2 },
        { hash: "c", createdAt: 3 },
      ],
      known,
    ),
  ).toContain("migrated by a newer version");
  // More migrations than this build, and the shared ones differ: another lineage (agentes.chat, a fork).
  const other = checkMigrations(
    [
      { hash: "a", createdAt: 1 },
      { hash: "z", createdAt: 5 },
      { hash: "y", createdAt: 6 },
    ],
    known,
  );
  expect(other).toContain("migrated by another build");
  expect(other).toContain("up to 0000_init");
  expect(other).toContain("from 0001_more on");
  expect(other).not.toContain("Deploy that version");
  // A migration merged after a newer one with its own older date: drizzle would skip it.
  const late = [...known, { tag: "0002_late", hash: "c", when: 2 }];
  expect(checkMigrations([{ hash: "a", createdAt: 1 }], late)).toContain("0002_late is dated before 0001_more");
});

test("each mismatch says its kind, which the desktop app acts on", () => {
  const kind = (applied: { hash: string; createdAt: number }[], list = known) => migrationMismatch(applied, list)?.kind;
  expect(kind([{ hash: "a", createdAt: 1 }])).toBeUndefined();
  expect(kind([{ hash: "x", createdAt: 1 }])).toBe("changed");
  const newer = [
    { hash: "a", createdAt: 1 },
    { hash: "b", createdAt: 2 },
    { hash: "c", createdAt: 3 },
  ];
  expect(kind(newer)).toBe("newer");
  const other = [
    { hash: "a", createdAt: 1 },
    { hash: "z", createdAt: 5 },
    { hash: "y", createdAt: 6 },
  ];
  expect(kind(other)).toBe("other_build");
  // Nothing shared at all is another build too.
  expect(kind([{ hash: "q", createdAt: 7 }, ...newer])).toBe("other_build");
  expect(kind([{ hash: "a", createdAt: 1 }], [...known, { tag: "0002_late", hash: "c", when: 2 }])).toBe("journal");
  expect(new MigrationMismatchError("m", "other_build").kind).toBe("other_build");
  expect(new MigrationMismatchError("m").kind).toBe("changed");
});

test("a migrated test database matches this build; tampering is refused before migrating", async () => {
  const { db, close } = await createTestDatabase();
  try {
    const files = knownMigrations(migrationsFolder);
    expect((await appliedMigrations(db)).length).toBe(files.length);
    await assertMigrationsMatch(db, migrationsFolder);

    // A migration file changed after it was applied (here: the record of it).
    await db.execute(
      sql`update drizzle.__drizzle_migrations set hash = 'changed' where created_at = ${files[3]?.when ?? 0}`,
    );
    const changed = await assertMigrationsMatch(db, migrationsFolder).catch((e) => e);
    expect(changed).toBeInstanceOf(MigrationMismatchError);
    expect(String(changed.message)).toContain(files[3]?.tag ?? "");
    await db.execute(
      sql`update drizzle.__drizzle_migrations set hash = ${files[3]?.hash ?? ""} where hash = 'changed'`,
    );

    // The database was migrated by a newer build.
    await db.execute(
      sql`insert into drizzle.__drizzle_migrations (hash, created_at) values ('future', 99999999999999)`,
    );
    const newer = await assertMigrationsMatch(db, migrationsFolder).catch((e) => e);
    expect(newer).toBeInstanceOf(MigrationMismatchError);
    expect(newer.kind).toBe("newer");
    expect(String(newer.message)).toContain("newer version");
  } finally {
    await close();
  }
});

test("journal dates only grow (the migrator skips a migration dated before the last applied one)", () => {
  const files = knownMigrations(migrationsFolder);
  for (let i = 1; i < files.length; i++) {
    const prev = files[i - 1];
    const cur = files[i];
    if (!prev || !cur) continue;
    expect({ tag: cur.tag, after: cur.when > prev.when }).toEqual({ tag: cur.tag, after: true });
  }
});
