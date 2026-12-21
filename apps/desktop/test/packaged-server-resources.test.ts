import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EXTERNAL, packageFolder } from "../../../scripts/native-package";

const REPO = resolve(import.meta.dir, "../../..");
const DESKTOP = join(REPO, "apps/desktop");

interface FileMatcherLike {
  from: string;
  to: string;
}

interface FileMatcherModule {
  getFileMatchers: (
    config: Record<string, unknown>,
    name: "extraResources",
    defaultDestination: string,
    options: {
      macroExpander: (pattern: string) => string;
      customBuildOptions: Record<string, unknown>;
      globalOutDir: string;
      defaultSrc: string;
    },
  ) => FileMatcherLike[] | null;
  copyFiles: (matchers: FileMatcherLike[] | null) => Promise<void>;
}

function loadFileMatcher(): FileMatcherModule {
  const fromDesktop = createRequire(join(DESKTOP, "package.json"));
  const fromBuilder = createRequire(fromDesktop.resolve("electron-builder"));
  return fromBuilder("app-builder-lib/out/fileMatcher") as FileMatcherModule;
}

describe("packaged server node_modules resources", () => {
  test("electron-builder extraResources copies server/node_modules for mac, win, and linux", async () => {
    const { getFileMatchers, copyFiles } = loadFileMatcher();
    const config = Bun.YAML.parse(readFileSync(join(DESKTOP, "electron-builder.yml"), "utf8")) as Record<
      string,
      unknown
    >;

    const root = mkdtempSync(join(tmpdir(), "dougbot-extra-res-"));
    try {
      const stage = join(root, "stage");
      const nativeServer = join(stage, "resources/native/server");
      mkdirSync(join(stage, "resources/icons"), { recursive: true });
      mkdirSync(join(stage, "resources/licenses"), { recursive: true });
      mkdirSync(join(stage, "resources/binaries/arm64"), { recursive: true });
      mkdirSync(join(stage, "resources/binaries/x64"), { recursive: true });
      mkdirSync(join(stage, "resources/native/web/assets"), { recursive: true });
      mkdirSync(join(stage, "resources/native/licenses/npm"), { recursive: true });
      mkdirSync(join(stage, "build/locales"), { recursive: true });
      writeFileSync(join(root, "LICENSE"), "license");
      writeFileSync(join(root, "NOTICE"), "notice");
      // Minimal placeholder structure matching what electron-builder resolves from projectDir.
      mkdirSync(join(root, "apps/desktop"), { recursive: true });
      mkdirSync(join(nativeServer, "lib"), { recursive: true });
      mkdirSync(join(nativeServer, "migrations"), { recursive: true });
      writeFileSync(join(nativeServer, "native.js"), "import './lib/native.js';\n");
      writeFileSync(join(nativeServer, "lib/native.js"), "export async function main() { return 0; }\n");
      writeFileSync(join(nativeServer, "migrations/0000.sql"), "SELECT 1;\n");

      for (const pkg of EXTERNAL) {
        const pkgDir = join(nativeServer, "node_modules", pkg);
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkg, version: "0.0.0" }));
        if (pkg === "@electric-sql/pglite") {
          mkdirSync(join(pkgDir, "dist"), { recursive: true });
          writeFileSync(join(pkgDir, "dist/pglite.wasm"), "wasm");
          writeFileSync(join(pkgDir, "dist/pglite.data"), "data");
        }
      }

      // Copy icons/licenses/binaries stubs under stage directly and point defaultSrc at stage so nothing mutates REPO.
      writeFileSync(join(stage, "resources/icons/app.png"), "png");
      writeFileSync(join(stage, "resources/licenses/LICENSE.txt"), "lic");
      writeFileSync(join(stage, "resources/native/web/index.html"), "<html></html>");
      writeFileSync(join(stage, "resources/native/web/assets/app.js"), "console.log(1);");
      for (const ext of ["gz", "br", "zst"]) {
        writeFileSync(join(stage, `resources/native/web/assets/app.js.${ext}`), ext);
      }
      writeFileSync(join(stage, "resources/native/licenses/npm/pkg.txt"), "npm");
      writeFileSync(join(stage, "resources/binaries/arm64/agentes-runner"), "bin-arm64");
      writeFileSync(join(stage, "resources/binaries/x64/agentes-runner"), "bin-x64");
      for (const arch of ["arm64", "x64"]) {
        writeFileSync(join(stage, "resources/binaries", arch, "mac-desktop-helper"), `helper-${arch}`, { mode: 0o755 });
      }
      writeFileSync(join(stage, "resources/binaries/x64/agentes-runner.exe"), "exe");
      writeFileSync(join(stage, "build/locales/InfoPlist.strings"), "");

      for (const [platformKey, arch] of [
        ["mac", "arm64"],
        ["mac", "x64"],
        ["win", "x64"],
        ["linux", "x64"],
      ] as const) {
        const outDir = join(root, "out", `${platformKey}-${arch}`);
        const dest = join(outDir, "resources");
        const platformConfig = (config[platformKey] ?? {}) as Record<string, unknown>;
        const matchers = getFileMatchers(config, "extraResources", dest, {
          // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder's own arch macro
          macroExpander: (p) => p.replaceAll("${arch}", arch),
          customBuildOptions: platformConfig,
          globalOutDir: outDir,
          defaultSrc: stage,
        });
        await copyFiles(matchers);

        expect(existsSync(join(dest, "server/native.js"))).toBe(true);
        expect(existsSync(join(dest, "server/lib/native.js"))).toBe(true);
        expect(existsSync(join(dest, "server/migrations/0000.sql"))).toBe(true);
        for (const pkg of EXTERNAL) {
          expect(existsSync(join(dest, "server/node_modules", pkg, "package.json"))).toBe(true);
        }
        expect(existsSync(join(dest, "server/node_modules/@electric-sql/pglite/dist/pglite.wasm"))).toBe(true);
        expect(existsSync(join(dest, "server/node_modules/@electric-sql/pglite/dist/pglite.data"))).toBe(true);
        expect(existsSync(join(dest, "web/assets/app.js"))).toBe(true);
        for (const ext of ["gz", "br", "zst"]) {
          expect(existsSync(join(dest, `web/assets/app.js.${ext}`))).toBe(false);
        }
        if (platformKey === "mac") {
          expect(readFileSync(join(dest, "bin/agentes-runner"), "utf8")).toBe(`bin-${arch}`);
          expect(readFileSync(join(dest, "bin/mac-desktop-helper"), "utf8")).toBe(`helper-${arch}`);
          expect(platformConfig.binaries).toContain("Contents/Resources/bin/mac-desktop-helper");
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("every desktop build checks voice pointing and clicking with the fetched native sidecar", () => {
    const workflow = Bun.YAML.parse(readFileSync(join(REPO, ".github/workflows/desktop.yml"), "utf8")) as {
      jobs: Record<
        string,
        {
          steps: { run?: string }[];
          needs?: string[];
          if?: string;
          strategy?: { matrix: { include: { arch: string; triple: string }[] } };
        }
      >;
    };
    const targets = (job: string) =>
      workflow.jobs[job]?.strategy?.matrix.include.map(({ arch, triple }) => [arch, triple]);
    expect(targets("linux-native")).toEqual(targets("linux"));
    expect(workflow.jobs["linux-native"]?.if).toBe(workflow.jobs.linux?.if);
    expect(workflow.jobs.publish?.needs).toContain("linux-native");
    expect(workflow.jobs.linux?.steps.some((step) => step.run?.includes("fetch-agent-desktop.ts"))).toBe(true);
    for (const platform of ["linux-native", "windows", "macos"]) {
      const scripts = workflow.jobs[platform]?.steps.map((step) => step.run ?? "").join("\n") ?? "";
      const fetched = scripts.indexOf("fetch-agent-desktop.ts");
      expect(fetched).toBeGreaterThan(-1);
      const runs = scripts
        .slice(fetched)
        .split("\n")
        .filter((line) => line.includes("native-apps-qa/bridge.ts"));
      for (const mode of ["--voice-point", "--voice"]) {
        expect(runs.some((line) => line.trim().endsWith(` ${mode}`))).toBe(true);
      }
    }
  });

  test("the Mac build compiles, signs and runs the screen sidecar shipped with the runner", () => {
    const workflow = Bun.YAML.parse(readFileSync(join(REPO, ".github/workflows/desktop.yml"), "utf8")) as {
      jobs: { macos: { steps: { run?: string }[] } };
    };
    const scripts = workflow.jobs.macos.steps.map((step) => step.run ?? "");
    const compile = scripts.findIndex((script) => script.includes("mac-desktop-helper.swift"));
    expect(compile).toBeGreaterThan(-1);
    expect(compile).toBeLessThan(scripts.findIndex((script) => script.includes("electron-builder --mac")));
    expect(scripts[compile]).toContain("arm64:arm64 x64:x86_64");
    expect(scripts[compile]).toContain('xcrun swiftc -O -swift-version 5 -target "$cpu-apple-macosx13.0"');
    expect(scripts[compile]).toContain('-o "$BIN_DIR/$arch/mac-desktop-helper"');
    const verify = scripts.find((script) => script.includes('lipo -archs "$RES/bin/$bin"'));
    expect(verify).toMatch(/for bin in [^;]* mac-desktop-helper;/);
    expect(verify).toContain('codesign --verify --strict --verbose=2 "$RES/bin/mac-desktop-helper"');
    expect(verify).toContain('"$RES/bin/mac-desktop-helper" | bun -e');
  });

  test("desktop.yml checks server/node_modules and verifies the server from inside the packaged app", () => {
    const yml = readFileSync(join(REPO, ".github/workflows/desktop.yml"), "utf8");

    // login-check must run against the packaged app's resources across all 3 OSes, never the pre-pack staging dir.
    expect(yml).not.toMatch(/login-check\.ts[^\n]*apps\/desktop\/resources\/native/);
    expect(yml).toContain(`mv "$RUNNER_TEMP"/native/${packageFolder("*")} native`);
    expect(yml).toContain('bun apps/desktop/scripts/server-smoke.ts "$RES/bin/agentes-runner" "$RES"');
    expect(yml).toContain('bun apps/desktop/scripts/server-smoke.ts "$RES/bin/agentes-runner.exe" "$RES"');
    expect(yml).toMatch(/login-check\.ts\s+"\$RES\/bin\/agentes-runner"\s+"\$RES"\s+"\$APP\/Contents\/MacOS\/DougBot"/);
    expect(yml).toMatch(
      /login-check\.ts\s+"\$RES\/bin\/agentes-runner\.exe"\s+"\$RES"[\s\\]+apps\/desktop\/release\/win-unpacked\/DougBot\.exe --pointer/,
    );
    expect(yml).toMatch(/@koromix\/koffi-win32-\$\{arch\}\/win32_\$\{arch\}\/koffi\.node/);
    expect(yml).toMatch(
      /login-check\.ts[\s\\]+"\$dir\/squashfs-root\/resources\/bin\/agentes-runner"\s+"\$dir\/squashfs-root\/resources"\s+"\$APPIMAGE"/,
    );

    // Every packaged artifact check must require bundled PGlite inside server/node_modules.
    expect(yml).toContain('"$RES/server/node_modules/@electric-sql/pglite/package.json"');
    expect(yml).toContain('"$R/server/node_modules/@electric-sql/pglite/package.json"');
    expect(yml).toContain("/resources/server/node_modules/@electric-sql/pglite/package.json");
    expect(yml).toContain('"$dir/squashfs-root/resources/server/node_modules/@electric-sql/pglite/package.json"');

    // Linux must also smoke-test the server directly from the extracted AppImage resources.
    expect(yml).toContain(
      'bun apps/desktop/scripts/server-smoke.ts "$dir/squashfs-root/resources/bin/agentes-runner" "$dir/squashfs-root/resources"',
    );

    // macOS builds are split per CPU architecture (arm64 + x64) rather than universal.
    expect(yml).toContain("electron-builder --mac --arm64 --x64 --publish never");
    expect(yml).not.toContain("--mac --universal");
    expect(yml).toContain("name: desktop-macos-arm64");
    expect(yml).toContain("name: desktop-macos-x64");
    expect(yml).toContain("Stamp build version");
    expect(yml).toContain("name: desktop-macos-arm64-dmg");
  });

  test("login-check and server-smoke disable Bun global cache/auto-install and reject missing server/node_modules", () => {
    for (const rel of ["apps/desktop/scripts/login-check.ts", "apps/desktop/scripts/server-smoke.ts"]) {
      const src = readFileSync(join(REPO, rel), "utf8");
      expect(src).toContain("--install=disable");
      expect(src).toContain("BUN_INSTALL");
      expect(src).toContain("BUN_INSTALL_CACHE_DIR");
      expect(src).toContain("USERPROFILE");
      expect(src).toContain("cwd: data");
      expect(src).toContain('WALLET_RELAY_URL: "off"');
      expect(src).toContain('TELEMETRY: "off"');
    }

    // Prove directly that with isolated env + --install=disable, Bun cannot mask missing server/node_modules.
    const root = mkdtempSync(join(tmpdir(), "dougbot-no-bun-cache-"));
    try {
      const emptyHome = join(root, "home");
      const emptyBun = join(root, "bun");
      const emptyCache = join(root, "bun-cache");
      const dataDir = join(root, "data");
      const serverLib = join(root, "packaged/resources/server/lib");
      mkdirSync(emptyHome, { recursive: true });
      mkdirSync(emptyBun, { recursive: true });
      mkdirSync(emptyCache, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(serverLib, { recursive: true });
      const entry = join(serverLib, "probe.js");
      writeFileSync(entry, 'import { PGlite } from "@electric-sql/pglite"; console.log(typeof PGlite);\n');

      const res = Bun.spawnSync([process.execPath, "--install=disable", entry], {
        cwd: dataDir,
        env: {
          PATH: process.env.PATH ?? "",
          BUN_BE_BUN: "1",
          HOME: emptyHome,
          USERPROFILE: emptyHome,
          BUN_INSTALL: emptyBun,
          BUN_INSTALL_CACHE_DIR: emptyCache,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(res.exitCode).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
