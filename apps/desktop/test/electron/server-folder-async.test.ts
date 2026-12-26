import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as f from "../../electron/main/server-folder";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dougbot-folder-async-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakeBundle(mark: string): string {
  const bundle = join(root, `bundle-${mark}`);
  mkdirSync(join(bundle, "server", "sub"), { recursive: true });
  mkdirSync(join(bundle, "web", "assets"), { recursive: true });
  writeFileSync(join(bundle, "server", "native.js"), `server-${mark}`);
  writeFileSync(join(bundle, "server", "sub", "worker.js"), `worker-${mark}`);
  writeFileSync(join(bundle, "web", "index.html"), `web-${mark}`);
  writeFileSync(join(bundle, "web", "assets", "app.js"), `asset-${mark}`);
  return bundle;
}

describe("pruneAsync", () => {
  test("matches sync prune semantics for prefix, keep, except, current, .tmp, and missing dirs", async () => {
    // Missing directory is a silent no-op.
    await f.pruneAsync(join(root, "does-not-exist"), "db-", 2, []);

    const makeFixture = (name: string) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      const entries = [
        { key: "db-0.1.0", sec: 1000 },
        { key: "db-0.2.0", sec: 2000 },
        { key: "db-0.3.0", sec: 3000 },
        { key: "db-0.4.0", sec: 4000 },
        { key: "db-keep-me", sec: 500 },
        { key: "db-0.5.0.tmp", sec: 500 },
        { key: "current", sec: 500 },
        { key: "other-file", sec: 500 },
      ];
      for (const { key, sec } of entries) {
        const p = join(dir, key);
        mkdirSync(p, { recursive: true });
        writeFileSync(join(p, "data"), key);
        const t = new Date(sec * 1000);
        utimesSync(p, t, t);
      }
      return dir;
    };

    const syncDir = makeFixture("sync-prune");
    const asyncDir = makeFixture("async-prune");

    f.prune(syncDir, "db-", 2, ["db-keep-me"]);
    await f.pruneAsync(asyncDir, "db-", 2, ["db-keep-me"]);

    const expected = ["current", "db-0.3.0", "db-0.4.0", "db-0.5.0.tmp", "db-keep-me", "other-file"];
    expect(readdirSync(syncDir).sort()).toEqual(expected);
    expect(readdirSync(asyncDir).sort()).toEqual(expected);
  });
});

describe("installVersionAsync", () => {
  test("preserves exact parity with sync installVersion across installs, updates, concurrent copy, and pruning", async () => {
    const syncFolder = new f.Folder(join(root, "sync-data"));
    const asyncFolder = new f.Folder(join(root, "async-data"));
    for (const dir of [syncFolder, asyncFolder]) {
      mkdirSync(dir.db(), { recursive: true });
      writeFileSync(join(dir.db(), "PG_VERSION"), "17");
    }

    const b1 = fakeBundle("v1");
    const b2 = fakeBundle("v2");
    const b3 = fakeBundle("v3");
    const b4 = fakeBundle("v4");

    // First install
    expect(f.installVersion(syncFolder, b1, "0.6.0")).toEqual({ kind: "first" });
    expect(await f.installVersionAsync(asyncFolder, b1, "0.6.0")).toEqual({ kind: "first" });
    expect(f.currentVersion(asyncFolder)).toBe("0.6.0");

    // Idempotent same version
    expect(f.installVersion(syncFolder, b1, "0.6.0")).toEqual({ kind: "same" });
    expect(await f.installVersionAsync(asyncFolder, b1, "0.6.0")).toEqual({ kind: "same" });

    // Update 0.6.0 -> 0.7.0 (creates db-0.6.0 backup)
    expect(f.installVersion(syncFolder, b2, "0.7.0")).toEqual({ kind: "update", from: "0.6.0" });
    expect(await f.installVersionAsync(asyncFolder, b2, "0.7.0")).toEqual({ kind: "update", from: "0.6.0" });
    // Backdate db-0.6.0 deterministically so mtime ordering across rapid updates is unambiguous.
    const t1 = new Date(1_700_000_000_000);
    utimesSync(join(syncFolder.backups(), "db-0.6.0"), t1, t1);
    utimesSync(join(asyncFolder.backups(), "db-0.6.0"), t1, t1);

    // Update 0.7.0 -> 0.8.0 (creates db-0.7.0 backup, prunes app/0.6.0)
    expect(f.installVersion(syncFolder, b3, "0.8.0")).toEqual({ kind: "update", from: "0.7.0" });
    expect(await f.installVersionAsync(asyncFolder, b3, "0.8.0")).toEqual({ kind: "update", from: "0.7.0" });
    const t2 = new Date(1_700_001_000_000);
    utimesSync(join(syncFolder.backups(), "db-0.7.0"), t2, t2);
    utimesSync(join(asyncFolder.backups(), "db-0.7.0"), t2, t2);

    // Update 0.8.0 -> 0.9.0 (creates db-0.8.0, prunes db-0.6.0 beyond KEEP_COPIES=2 and app/0.7.0)
    expect(f.installVersion(syncFolder, b4, "0.9.0")).toEqual({ kind: "update", from: "0.8.0" });
    expect(await f.installVersionAsync(asyncFolder, b4, "0.9.0")).toEqual({ kind: "update", from: "0.8.0" });

    // Compare final layouts and contents between sync and async folders
    expect(f.currentVersion(asyncFolder)).toBe("0.9.0");
    expect(readdirSync(asyncFolder.apps()).sort()).toEqual(readdirSync(syncFolder.apps()).sort());
    expect(readdirSync(asyncFolder.apps()).sort()).toEqual(["0.8.0", "0.9.0", "current"]);
    expect(readdirSync(asyncFolder.backups()).sort()).toEqual(readdirSync(syncFolder.backups()).sort());
    expect(readdirSync(asyncFolder.backups()).sort()).toEqual(["db-0.7.0", "db-0.8.0"]);

    // Verify both concurrently copied server/ and web/ trees are complete
    expect(readFileSync(join(asyncFolder.copy("0.9.0"), "server", "native.js"), "utf8")).toBe("server-v4");
    expect(readFileSync(join(asyncFolder.copy("0.9.0"), "server", "sub", "worker.js"), "utf8")).toBe("worker-v4");
    expect(readFileSync(join(asyncFolder.copy("0.9.0"), "web", "index.html"), "utf8")).toBe("web-v4");
    expect(readFileSync(join(asyncFolder.copy("0.9.0"), "web", "assets", "app.js"), "utf8")).toBe("asset-v4");
    expect(readFileSync(join(asyncFolder.backups(), "db-0.8.0", "PG_VERSION"), "utf8")).toBe("17");
    if (process.platform !== "win32") {
      expect(lstatSync(asyncFolder.current()).isSymbolicLink() && readlinkSync(asyncFolder.current())).toBe("0.9.0");
    }
  });

  test("honors notHeld before switching current or pruning, and skips backup prune when db is absent", async () => {
    const dir = new f.Folder(join(root, "guarded"));
    mkdirSync(dir.db(), { recursive: true });
    writeFileSync(join(dir.db(), "PG_VERSION"), "17");
    await f.installVersionAsync(dir, fakeBundle("g1"), "1.0.0");

    const prevCheck = f.notHeldCheckNow();
    f.setNotHeldCheck(() => {
      throw new Error("server is still running");
    });
    try {
      await expect(f.installVersionAsync(dir, fakeBundle("g2"), "1.1.0")).rejects.toThrow("server is still running");
      expect(f.currentVersion(dir)).toBe("1.0.0");
      expect(existsSync(dir.copy("1.0.0"))).toBe(true);
    } finally {
      f.setNotHeldCheck(prevCheck);
    }

    // Without a db directory, update still switches versions and does not touch backups.
    const noDb = new f.Folder(join(root, "no-db"));
    mkdirSync(join(noDb.backups(), "db-old-1"), { recursive: true });
    mkdirSync(join(noDb.backups(), "db-old-2"), { recursive: true });
    mkdirSync(join(noDb.backups(), "db-old-3"), { recursive: true });
    await f.installVersionAsync(noDb, fakeBundle("n1"), "1.0.0");
    expect(await f.installVersionAsync(noDb, fakeBundle("n2"), "1.1.0")).toEqual({ kind: "update", from: "1.0.0" });
    expect(readdirSync(noDb.backups()).sort()).toEqual(["db-old-1", "db-old-2", "db-old-3"]);
  });
});
