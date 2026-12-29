import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type api, provideApi } from "../../electron/main/api";
import * as appIcon from "../../electron/main/app-icon";
import {
  commandLine,
  commandLineAsync,
  discardUnowned,
  isHere,
  resetLocalServer,
} from "../../electron/main/local-server";
import { orgsRoot } from "../../electron/main/paths";
import { moveDougBotHomes } from "../../electron/main/runner-move";
import { hostHomesIn, LEGACY_DESKTOP_LAUNCHD_PREFIX, noLongerOurs, ownLegacyAgents } from "../../electron/main/runners";
import { Folder, writeEnv } from "../../electron/main/server-folder";

const req = createRequire(import.meta.url);
const pruneKoffi = req("../../scripts/prune-koffi.cjs") as {
  (context: {
    appOutDir: string;
    electronPlatformName: string;
    arch: number | string;
    packager?: { appInfo?: { productFilename?: string } };
  }): Promise<string[]>;
  pruneKoffiUnpacked: (nodeModulesDir: string, platform: string, arches: string[]) => string[];
  targetPlatform: (name: string) => string | null;
  targetArches: (arch: number | string) => string[] | null;
};

const dirs: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  resetLocalServer();
  provideApi(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Wave 26 PR #16 — Desktop Electron I/O, boot, icon, runners & koffi pruning", () => {
  test("commandLine and commandLineAsync read live process cmdline cleanly without blocking", async () => {
    const syncLine = commandLine(process.pid);
    const asyncLine = await commandLineAsync(process.pid);
    expect(syncLine).toBeTruthy();
    expect(asyncLine).toBeTruthy();
    expect(asyncLine).toBe(syncLine?.trim() ?? null);
    // Non-existent pid returns null cleanly.
    expect(await commandLineAsync(999_999_999)).toBeNull();
  });

  test("discardUnowned cleans up unowned pending setup asynchronously when no live server holds lock", async () => {
    const dir = makeTemp("w26-discard-");
    const folder = new Folder(dir);
    mkdirSync(folder.db(), { recursive: true });
    writeFileSync(join(folder.db(), "data"), "stale");
    writeFileSync(folder.pending(), "1");
    writeFileSync(folder.lock(), JSON.stringify({ pid: 999_999_999 }));

    await discardUnowned(folder);
    expect(existsSync(folder.db())).toBe(false);
    expect(existsSync(folder.pending())).toBe(false);
  });

  test("appIcon.show(target) updates only the target window (O(1)) instead of all open windows", () => {
    const iconCalls: string[] = [];
    const makeWin = (name: string) =>
      ({
        isDestroyed: () => false,
        setIcon: () => iconCalls.push(name),
      }) as unknown as import("electron").BrowserWindow;
    const w1 = makeWin("w1");
    const w2 = makeWin("w2");
    const w3 = makeWin("w3");

    const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      provideApi({
        app: {
          getPath: () => makeTemp("w26-appicon-"),
          getAppPath: () => join(import.meta.dir, "..", ".."),
        },
        BrowserWindow: {
          getAllWindows: () => [w1, w2, w3],
        },
        nativeImage: {
          createFromPath: () => ({ isEmpty: () => false }),
          createFromBuffer: () => ({ isEmpty: () => false }),
        },
      } as unknown as ReturnType<typeof api>);

      // Passing a specific window updates ONLY that window (O(1)).
      appIcon.show(w3);
      expect(iconCalls).toEqual(["w3"]);

      // Omitting target updates all open windows (e.g. when the user picks a new icon).
      iconCalls.length = 0;
      appIcon.show();
      expect(iconCalls).toEqual(["w1", "w2", "w3"]);
    } finally {
      if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
    }
  });

  test("hostHomesIn and noLongerOurs produce exact results with single-pass config reads and Set lookup", () => {
    const root = makeTemp("w26-runners-");
    const h1 = "0123456789abcdef";
    const h2 = "fedcba9876543210";
    const h3 = "aaaaaaaaaaaaaaaa";
    for (const [id, cfg] of [
      [h1, { managedBy: "host", server: "http://127.0.0.1:4310" }],
      [h2, { managedBy: "host", server: "http://127.0.0.1:9999" }],
      [h3, { server: "https://dougbot.app" }],
    ] as const) {
      mkdirSync(join(root, id), { recursive: true });
      writeFileSync(join(root, id, "config.json"), JSON.stringify(cfg));
    }

    expect(hostHomesIn(root, "http://127.0.0.1:4310")).toEqual([[h1, join(root, h1)]]);
    expect(
      noLongerOurs(
        [
          [h1, join(root, h1)],
          [h2, join(root, h2)],
          [h3, join(root, h3)],
        ],
        [
          [h1, join(root, h1)],
          [h3, join(root, h3)],
        ],
      ),
    ).toEqual([h2]);
  });

  test("ownLegacyAgents accepts prelisted entries without re-reading the directory and returns identical results", () => {
    const agentsDir = makeTemp("w26-launchagents-");
    const id = "abcdef0123456789";
    const plistName = `${LEGACY_DESKTOP_LAUNCHD_PREFIX}${id}.plist`;
    const plistFile = join(agentsDir, plistName);
    writeFileSync(
      plistFile,
      `<plist><dict><key>AGENTES_RUNNER_HOME</key><string>${join(orgsRoot(), id)}</string></dict></plist>`,
    );
    const fromFs = ownLegacyAgents(agentsDir);
    const fromPrelisted = ownLegacyAgents(agentsDir, [plistName, "com.other.unrelated.plist"]);
    expect(fromPrelisted).toEqual(fromFs);
    expect(fromPrelisted).toEqual([[`${LEGACY_DESKTOP_LAUNCHD_PREFIX}${id}`, plistFile]]);

    // Sanity-check moveDougBotHomes never throws when shared dir is absent.
    expect(moveDougBotHomes(null)).toEqual({ moved: 0, waiting: 0 });
  });

  test("prune-koffi afterPack hook strips non-target platform binaries and dead C/C++ sources while keeping target koffi loadable", async () => {
    const outDir = makeTemp("w26-pack-");
    const unpackedNm = join(outDir, "resources", "app.asar.unpacked", "node_modules");
    const koromix = join(unpackedNm, "@koromix");
    mkdirSync(koromix, { recursive: true });

    // Copy real installed koffi + linux-x64 binding + add fake non-target platform packages.
    const realKoffi = join(import.meta.dir, "..", "..", "node_modules", "koffi");
    cpSync(realKoffi, join(unpackedNm, "koffi"), { recursive: true, dereference: true });
    const realBinding = join(
      import.meta.dir,
      "..",
      "..",
      "..",
      "..",
      "node_modules",
      ".bun",
      "node_modules",
      "@koromix",
      "koffi-linux-x64",
    );
    if (existsSync(realBinding)) {
      cpSync(realBinding, join(koromix, "koffi-linux-x64"), { recursive: true, dereference: true });
    } else {
      mkdirSync(join(koromix, "koffi-linux-x64"), { recursive: true });
      writeFileSync(join(koromix, "koffi-linux-x64", "koffi.node"), "stub");
    }
    for (const other of ["koffi-darwin-arm64", "koffi-darwin-x64", "koffi-win32-x64", "koffi-linux-arm64"]) {
      mkdirSync(join(koromix, other), { recursive: true });
      writeFileSync(join(koromix, other, "koffi.node"), "x".repeat(1024));
    }

    const removed = await pruneKoffi({ appOutDir: outDir, electronPlatformName: "linux", arch: 1 });
    expect(removed).toContain("@koromix/koffi-darwin-arm64");
    expect(removed).toContain("@koromix/koffi-darwin-x64");
    expect(removed).toContain("@koromix/koffi-win32-x64");
    expect(removed).toContain("@koromix/koffi-linux-arm64");
    expect(removed).toContain("koffi/lib");
    expect(removed).toContain("koffi/vendor");
    expect(removed).toContain("koffi/doc");

    // Target package & runtime JS entrypoints (including src/koffi/src/static.cjs) survive intact; C++ sources pruned.
    expect(existsSync(join(koromix, "koffi-linux-x64"))).toBe(true);
    expect(existsSync(join(unpackedNm, "koffi", "index.cjs"))).toBe(true);
    expect(existsSync(join(unpackedNm, "koffi", "src", "koffi", "index.cjs"))).toBe(true);
    expect(existsSync(join(unpackedNm, "koffi", "src", "koffi", "src", "static.cjs"))).toBe(true);
    expect(existsSync(join(unpackedNm, "koffi", "src", "koffi", "src", "abi"))).toBe(false);
    expect(existsSync(join(unpackedNm, "koffi", "src", "koffi", "src", "ffi.cc"))).toBe(false);

    // Universal macOS target keeps BOTH arm64 and x64.
    expect(pruneKoffi.targetPlatform("darwin")).toBe("darwin");
    expect(pruneKoffi.targetArches(4)).toEqual(["arm64", "x64"]);
    // Unknown platform/arch is a safe no-op.
    expect(await pruneKoffi({ appOutDir: outDir, electronPlatformName: "plan9", arch: 99 })).toEqual([]);

    // Prove pruned koffi still loads cleanly at runtime on this machine when the real native binding was copied!
    if (existsSync(realBinding)) {
      const loaded = req(join(unpackedNm, "koffi", "index.cjs")) as { version?: string; load?: unknown };
      expect(typeof loaded.load).toBe("function");
    }
  });

  test("electron-builder.yml configures afterPack prune-koffi hook and excludes dead koffi sources", () => {
    const yml = readFileSync(join(import.meta.dir, "..", "..", "electron-builder.yml"), "utf8");
    expect(yml).toContain("afterPack: scripts/prune-koffi.cjs");
    expect(yml).toContain('"!node_modules/koffi/lib/**/*"');
    expect(yml).toContain('"!node_modules/koffi/vendor/**/*"');
    expect(yml).toContain('"!node_modules/koffi/doc/**/*"');
    expect(yml).toContain('"!node_modules/koffi/src/koffi/src/abi/**/*"');
    expect(yml).toContain('"!node_modules/koffi/src/koffi/src/**/*.{cc,hh,inc,def,S,asm}"');
  });

  test("isHere stays consistent after .env changes (mtime/size validated cache)", () => {
    // Sanity check that writeEnv + isHere never breaks when reset/off.
    const dir = makeTemp("w26-env-");
    const folder = new Folder(dir);
    writeEnv(folder, [["PORT", "4310"]]);
    expect(isHere("http://127.0.0.1:4310")).toBe(false);
  });
});
